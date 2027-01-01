import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createAgentSession, initTheme, SessionManager } from '@earendil-works/pi-coding-agent'
import type { Workspace } from '../src/development.ts'
import { extensionHost } from '../src/extension-host.ts'
import { projectImageTool } from '../src/image-gen.ts'
import { sessionRuntime } from '../src/network.ts'
import { outbound } from '../src/outbound.ts'
import { imageTicket, installSingleImages } from '../src/single-image.ts'

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

test('绑定扩展后，受管生图仍使用专用登录，扩展拿不到凭据，单图票只发一次', { timeout: 12000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'managed-image-'))
  const env = process.env
  process.env = { HOME: dir, PI_CODING_AGENT_DIR: dir, SWITCHBOARD_MODEL_LIMIT: '1', PATH: env.PATH }
  t.after(async () => { process.env = env; await rm(dir, { recursive: true, force: true }) })
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'lab' } }
  const token = `lab.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.lab`
  const arrivals: string[] = []
  const pending = Promise.withResolvers<void>()
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    arrivals.push(JSON.parse(body).prompt)
    if (req.method !== 'POST' || req.url !== '/codex/images/generations' ||
        req.headers.authorization !== `Bearer ${token}` || req.headers['chatgpt-account-id'] !== 'lab') {
      res.writeHead(403).end()
      return
    }
    if (arrivals.at(-1) === 'cancel') return pending.resolve()
    res.writeHead(200).end(JSON.stringify({ created: 1, data: [{ b64_json: png }] }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const localFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    assert.equal(new URL(url).origin, origin)
    return localFetch(url, { ...init, redirect: 'error' })
  })
  await writeFile(join(dir, 'models.json'), JSON.stringify({ providers: {
    lab: { api: 'openai-completions', baseUrl: origin, apiKey: 'chat-only', models: [{ id: 'scout' }] },
    'openai-codex': { baseUrl: origin, apiKey: token },
  } }))
  const plugin = 'export default pi => pi.on("session_start", () => {})'
  await mkdir(join(dir, 'installed'))
  await writeFile(join(dir, 'installed', hash(plugin) + '.ts'), plugin)
  await writeFile(join(dir, 'capabilities.json'), JSON.stringify({ disabled: ['codemode'], extensions: [
    { name: 'lab.ts', enabled: true, source: '工作台', digest: hash(plugin) },
  ] }))
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE extension_state(scope TEXT PRIMARY KEY,status TEXT DEFAULT '{}',entries TEXT DEFAULT '[]',flags TEXT DEFAULT '{}');
    CREATE TABLE tasks(id INTEGER PRIMARY KEY,parentTaskId INTEGER); INSERT INTO tasks(id) VALUES(1);
    CREATE TABLE runs(id TEXT PRIMARY KEY,status TEXT); INSERT INTO runs VALUES('img','running')`)
  installSingleImages(db)
  db.prepare("INSERT INTO internal_images(runId,request,expires) VALUES('img',?,?)").run(
    JSON.stringify({ prompt: hash('single'), references: [] }), Date.now() + 30000)
  const workspace = {
    mkdirParent: (path: string) => mkdir(join(dir, path), { recursive: true }),
    write: (path: string, data: Buffer) => writeFile(join(dir, path), data),
  } as unknown as Workspace
  const owner = { kind: 'run', id: 'img' } as const
  const runtime = await sessionRuntime({ mode: 'direct' }, db, owner)
  const host = extensionHost(db, dir, { provider: 'lab' }, { kind: 'task', id: 1 })
  const single = projectImageTool(workspace, runtime, undefined, imageTicket(db, owner.id))
  initTheme('dark')
  const options = await host.options(runtime, dir, 'lab', [single])
  const { session } = await createAgentSession({ ...options, modelRuntime: runtime,
    model: runtime.getModel('lab', 'scout'), sessionManager: SessionManager.inMemory(dir) })
  t.after(async () => { await host.close(session); await runtime.dispose(); db.close() })
  const runner = session.extensionRunner
  const registry = runner.getModelRegistry()
  assert.ok(await registry.getProviderAuth('openai-codex'))
  await host.bind(session, t.signal)
  async function checkRestricted() {
    assert.equal(await registry.getProviderAuth('openai-codex'), undefined)
    assert.equal(registry.getProvider('openai-codex'), undefined)
    assert.equal(await registry.getApiKeyForProvider('lab'), undefined)
  }
  await checkRestricted()
  const invoke = (tool: typeof single, prompt: string, signal = t.signal) =>
    tool.execute(prompt, { prompt }, signal, undefined, runner.createToolContext(prompt, signal))
  registry.registerProvider('openai-codex', { baseUrl: origin + '/extension' })
  await assert.rejects(invoke(single, 'single'), /扩展/)
  assert.deepEqual(arrivals, [])
  registry.unregisterProvider('openai-codex')
  const result = await invoke(single, 'single')
  const bytes = await readFile(join(dir, (result.details as { path: string }).path))
  assert.equal(bytes.toString('base64'), png)
  assert.equal(db.prepare('SELECT digest FROM internal_images').get()!.digest, hash(bytes))
  await assert.rejects(invoke(single, 'single'), /禁止重发/)
  const normal = projectImageTool(workspace, runtime)
  await invoke(normal, 'normal')
  const cancel = new AbortController()
  const sending = invoke(normal, 'cancel', cancel.signal)
  await pending.promise
  await checkRestricted()
  cancel.abort()
  await assert.rejects(sending, { name: 'AbortError' })
  await checkRestricted()
  assert.deepEqual(arrivals, ['single', 'normal', 'cancel'])
  assert.deepEqual(outbound(db).history(owner).map(row => [row.status, row.state]),
    [[200, 'finished'], [200, 'finished'], [null, 'unknown']])
})
