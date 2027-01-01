import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import type { Workspace } from '../src/development.ts'
import { extensionHost } from '../src/extension-host.ts'
import { piImageTool } from '../src/image-gen.ts'
import { sessionRuntime } from '../src/network.ts'
import { outbound } from '../src/outbound.ts'
import { actionJournal, installActionReferences } from '../src/run-actions.ts'
import { imageTicket, installSingleImages } from '../src/single-image.ts'

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const bytes = Buffer.from(png, 'base64')
const owner = { kind: 'run', id: 'img' } as const

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'managed-image-'))
  const env = process.env
  process.env = { HOME: dir, PI_CODING_AGENT_DIR: dir, SWITCHBOARD_LAB: '1', SWITCHBOARD_MODEL_LIMIT: '1', PATH: env.PATH }
  t.after(async () => { process.env = env; await rm(dir, { recursive: true, force: true }) })
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'lab' } }
  const token = `lab.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.lab`
  const arrivals: string[] = []
  const pending = Promise.withResolvers<void>()
  const server = createServer(async (req, res) => {
    const body = await json(req) as { prompt: string }
    arrivals.push(body.prompt)
    if (req.method !== 'POST' || req.url !== '/codex/images/generations' ||
        req.headers.authorization !== `Bearer ${token}` || req.headers['chatgpt-account-id'] !== 'lab') {
      res.writeHead(403).end()
      return
    }
    if (body.prompt === 'cancel') return pending.resolve()
    res.writeHead(200).end(JSON.stringify({ created: 1, data: [{ b64_json: png }] }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const localFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (url: string | Request, init: RequestInit) => {
    assert.equal(new URL(url instanceof Request ? url.url : url).origin, origin)
    return localFetch(url, { ...init, redirect: 'error' })
  })
  await writeFile(join(dir, 'models.json'), JSON.stringify({ providers: {
    lab: { api: 'openai-completions', baseUrl: origin + '/v1', apiKey: 'chat-only', models: [{ id: 'scout', input: ['text', 'image'] }] },
    'openai-codex': { baseUrl: origin, apiKey: token },
  } }))
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE extension_state(scope TEXT PRIMARY KEY,status TEXT DEFAULT '{}',entries TEXT DEFAULT '[]',flags TEXT DEFAULT '{}');
    CREATE TABLE tasks(id INTEGER PRIMARY KEY,parentTaskId INTEGER); INSERT INTO tasks(id) VALUES(1);
    CREATE TABLE runs(id TEXT PRIMARY KEY,status TEXT,taskId,retryOf,resumedFrom,parentRunId,sourceRunId,recovery);
    INSERT INTO runs(id,status,taskId) VALUES('img','running',1);
    CREATE TABLE run_actions(id INTEGER PRIMARY KEY,runId,label,fingerprint,external,state)`)
  installActionReferences(db)
  installSingleImages(db)
  db.prepare("INSERT INTO internal_images(runId,request,expires) VALUES('img',?,?)").run(
    JSON.stringify({ prompt: hash('single'), references: [] }), Date.now() + 30000)
  const workspace = {
    access: (path: string) => access(join(dir, path)),
    readFile: (path: string) => readFile(join(dir, path)),
    mkdirParent: (path: string) => mkdir(join(dir, path), { recursive: true }),
    write: (path: string, data: Buffer) => writeFile(join(dir, path), data),
  } as unknown as Workspace
  const runtime = await sessionRuntime({ mode: 'direct' }, db, owner, t.signal)
  t.after(async () => { await runtime.dispose(); db.close() })
  const journal = actionJournal(db, owner.id)
  const manager = SessionManager.inMemory(dir)
  const history = () => outbound(db).history(owner).map(row => [row.status, row.state])
  return { dir, token, origin, db, workspace, runtime, manager, journal, arrivals, pending, history }
}

test('生图代理保留专用登录和单次票，普通图独立执行，已发送后停止须对账', { timeout: 12000 }, async t => {
  const { dir, origin, db, workspace, runtime, manager, journal, arrivals, pending, history } = await fixture(t)
  let saves = 0
  const single = piImageTool(workspace, runtime, manager, imageTicket(db, owner.id), journal, async () => { saves++ })
  const invoke = () => single.execute('img', { prompt: 'single' }, t.signal, () => {})
  runtime.registerProvider('openai-codex', { baseUrl: origin + '/extension' })
  await assert.rejects(invoke, /扩展/)
  assert.deepEqual(arrivals, [])
  runtime.unregisterProvider('openai-codex')
  const result = await invoke()
  assert.deepEqual(await readFile(join(dir, (result.details as { path: string }).path)), bytes)
  assert.equal(db.prepare('SELECT digest FROM internal_images').get()!.digest, hash(bytes))
  assert.equal(saves, 1)
  await assert.rejects(invoke, /未重复执行/)
  const normal = piImageTool(workspace, runtime, manager, undefined, journal)
  await normal.execute('normal', { prompt: 'normal' }, t.signal, () => {})
  await journal.reconcile(async () => 'unknown', true)
  const cancel = new AbortController()
  const sending = normal.execute('cancel', { prompt: 'cancel' }, cancel.signal, () => {})
  await pending.promise
  cancel.abort()
  await assert.rejects(sending, { name: 'AbortError' })
  await assert.rejects(journal.reconcile(async () => 'unknown', true), /待核对/)
  await assert.rejects(normal.execute('retry', { prompt: 'cancel' }, t.signal, () => {}), /待核对/)
  assert.deepEqual(arrivals, ['single', 'normal', 'cancel'])
  assert.deepEqual(history(), [[200, 'finished'], [200, 'finished'], [null, 'unknown']])
})

test('服务已回图但副本写错字节，不能登记完成、存单图回执或换号再发', async t => {
  const { dir, db, workspace, runtime, manager, journal, arrivals } = await fixture(t)
  const broken = { ...workspace, write: async (path: string) => writeFile(join(dir, path), '已写入') }
  const tool = piImageTool(broken, runtime, manager, imageTicket(db, owner.id), journal)
  const invoke = (id: string) => tool.execute(id, { prompt: 'single' }, t.signal, () => {})
  await assert.rejects(invoke('first'), /副本/)
  assert.equal(db.prepare('SELECT digest FROM internal_images').get()!.digest, null)
  await assert.rejects(journal.reconcile(async () => 'unknown', true), /待核对/)
  await assert.rejects(invoke('again'), /待核对/)
  assert.deepEqual(arrivals, ['single'])
})

test('生产插件从独立箱执行，不能取得生图凭据、提供方或直接发模型请求', { skip: process.platform !== 'darwin', timeout: 12000 }, async t => {
  const { dir, db, arrivals } = await fixture(t)
  const plugin = `export default pi => pi.registerTool({
    name: 'check_login', label: 'check', description: 'check', parameters: { type: 'object', properties: {} },
    async execute(id, params, signal, update, ctx) {
      const r = ctx.modelRegistry, name = 'openai-codex'
      if (await r.getProviderAuth(name) || r.getProvider(name) || await r.getApiKeyForProvider(name) ||
        await r.getApiKeyForProvider('lab') || (await r.getApiKeyAndHeaders(ctx.model)).ok ||
        r.getRegisteredNativeProvider?.(name) || r.getRegisteredProviderConfig?.(name)) throw Error('可读取凭据')
      const denied = []
      for (const method of ['complete','stream','streamSimple','classify','generateImages']) {
        try { await r[method](ctx.model, {}) } catch (e) { if (e.message.includes('受管')) denied.push(method) }
      }
      return {content:[{type:'text',text:denied.join(',')}]}
    }
  })`
  await mkdir(join(dir, 'installed'))
  await writeFile(join(dir, 'installed', hash(plugin) + '.ts'), plugin)
  await writeFile(join(dir, 'capabilities.json'), JSON.stringify({ disabled: ['codemode'], extensions: [
    { name: 'lab.ts', enabled: true, source: '工作台', digest: hash(plugin) },
  ] }))
  const host = extensionHost(db, dir, { provider: 'lab', model: 'scout' }, { kind: 'task', id: 1 })
  const plugins = await host.openTools(t.signal, ['image_gen'])
  try {
    const result = await plugins.tools[0].execute('check', {}, t.signal, undefined)
    assert.deepEqual(result.content, [{ type: 'text', text: 'complete,stream,streamSimple,classify,generateImages' }])
    assert.deepEqual(arrivals, [])
  } finally { await plugins.close() }
})
