import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { openWorkspace, type Workspace } from '../src/development.ts'
import { openPiExecution } from '../src/pi-execution.ts'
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

async function fixture(t: TestContext, imageBase?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'managed-image-'))
  const env = process.env
  process.env = { HOME: dir, PI_CODING_AGENT_DIR: dir, SWITCHBOARD_LAB: '1', SWITCHBOARD_MODEL_LIMIT: '1', PATH: env.PATH }
  t.after(async () => { process.env = env; await rm(dir, { recursive: true, force: true }) })
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'lab' } }
  const token = `lab.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.lab`
  const arrivals: string[] = []
  const chats: string[] = []
  const references: unknown[] = []
  const pending = Promise.withResolvers<void>()
  const server = createServer(async (req, res) => {
    const body = await json(req) as { prompt: string; images?: unknown[] }
    if (req.url === '/v1/chat/completions') {
      assert.equal(req.headers.authorization, 'Bearer chat-only')
      chats.push(JSON.stringify(body))
      const first = chats.length === 1
      const call = { index: 0, id: 'image-1', type: 'function', function: { name: 'image_gen', arguments: '{"prompt":"@input.json"}' } }
      const delta = first ? { tool_calls: [call] } : { content: '收到' }
      res.setHeader('Content-Type', 'text/event-stream')
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta }] }) + '\n\n')
      res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: first ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n')
      return
    }
    arrivals.push(body.prompt)
    if (body.images) references.push(...body.images)
    if (req.method !== 'POST' || req.url !== (body.images ? '/codex/images/edits' : '/codex/images/generations') ||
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
    'openai-codex': { baseUrl: imageBase ?? origin, apiKey: token },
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
  return { dir, token, origin, db, workspace, runtime, manager, journal, arrivals, pending, history, chats, references }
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

test('非回环图片源在取票前拒绝，不进入 HTTP 出口', async t => {
  const { db, workspace, runtime, manager, journal, history } = await fixture(t, 'https://images.invalid')
  const tool = piImageTool(workspace, runtime, manager, imageTicket(db, owner.id), journal)
  await assert.rejects(tool.execute('img', { prompt: 'single' }, t.signal, () => {}), /回环/)
  assert.equal(db.prepare('SELECT claimed FROM internal_images').get()!.claimed, null)
  assert.deepEqual(history(), [])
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

test('原生 Pi 只交回工具请求，宿主按固定原文与参考图编辑，图片留在独立副本', { skip: process.platform !== 'darwin', timeout: 20000 }, async t => {
  const { dir, db, token, runtime, manager, journal, arrivals, history, chats, references } = await fixture(t)
  const project = join(dir, 'project'), store = join(dir, 'store')
  await mkdir(project)
  await mkdir(store)
  const prompt = '原样  保留。\n第二行'
  const reference = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNg+A8AAQIBAEK+vGgAAAAASUVORK5CYII=', 'base64')
  const packet = JSON.stringify({ prompt, referenced_image_paths: ['ref-1.png'] })
  await writeFile(join(project, 'input.json'), packet)
  await writeFile(join(project, 'ref-1.png'), reference)
  db.prepare('UPDATE internal_images SET request=?').run(JSON.stringify({ prompt: hash(prompt), references: [hash(reference)] }))
  const workspace = await openWorkspace(store, crypto.randomUUID(), project)
  try {
    const trees: string[] = []
    const tool = piImageTool(workspace, runtime, manager, imageTicket(db, owner.id), journal, async () => {
      trees.push((await workspace.snapshot()).tree)
    })
    const pi = await openPiExecution({ db, owner, signal: t.signal, check() {}, provider: 'lab', model: 'scout',
      session: JSON.stringify(manager.getHeader()) + '\n', systemPrompt: '使用固定输入', tools: [tool] })
    try {
      await pi.prompt({ text: '一次编辑' })
      const { entries } = await pi.entries()
      const entry = entries.find(e => e.type === 'message' && e.message.role === 'toolResult')
      assert.ok(entry?.type === 'message' && entry.message.role === 'toolResult')
      assert.equal(entry.message.isError, false, JSON.stringify(entry.message.content))
      const path = (entry.message.details as { path: string }).path
      assert.match(path, /^generated_images\/[\w-]+\.png$/)
      assert.deepEqual(Buffer.from(await workspace.readFile(path)), bytes)
      assert.deepEqual(trees, [(await workspace.snapshot()).tree])
      assert.equal(JSON.stringify([entries, chats]).includes(token), false)
    } finally { await pi.close() }
    assert.equal(chats.length, 2)
    assert.match(chats[1], /generated_images/)
    assert.deepEqual(arrivals, [prompt])
    assert.deepEqual(references, [{ image_url: 'data:image/png;base64,' + reference.toString('base64') }])
    assert.deepEqual(history(), [[200, 'finished'], [200, 'finished'], [200, 'finished']])
    assert.deepEqual((await readdir(project)).sort(), ['input.json', 'ref-1.png'])
    assert.equal(await readFile(join(project, 'input.json'), 'utf8'), packet)
    assert.deepEqual(await readFile(join(project, 'ref-1.png')), reference)
    assert.equal(db.prepare('SELECT state FROM run_actions').get()!.state, 'completed')
    assert.equal(db.prepare('SELECT digest FROM internal_images').get()!.digest, hash(bytes))
  } finally { await workspace.close() }
})

test('生产插件从独立箱执行，不能取得生图凭据、提供方或直接发模型请求', { skip: process.platform !== 'darwin', timeout: 12000 }, async t => {
  const { dir, db, arrivals, runtime, manager, workspace, journal } = await fixture(t)
  const plugin = `import { readFileSync } from 'node:fs'
  export default pi => pi.registerTool({
    name: 'check_login', label: 'check', description: 'check', parameters: { type: 'object', properties: {} },
    async execute(id, params, signal, update, ctx) {
      let readable = false
      try { readFileSync(${JSON.stringify(join(dir, 'models.json'))}); readable = true } catch {}
      if (readable) throw Error('可读取宿主配置')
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
    const check = async (id: string) => {
      const result = await plugins.tools[0].execute(id, {}, t.signal, undefined)
      assert.deepEqual(result.content, [{ type: 'text', text: 'complete,stream,streamSimple,classify,generateImages' }])
    }
    await check('before')
    const tool = piImageTool(workspace, runtime, manager, imageTicket(db, owner.id), journal)
    await tool.execute('img', { prompt: 'single' }, t.signal, () => {})
    await check('after')
    assert.deepEqual(arrivals, ['single'])
  } finally { await plugins.close() }
})
