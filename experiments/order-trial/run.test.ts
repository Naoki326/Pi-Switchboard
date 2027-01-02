import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { readOrderTree } from './files.ts'

const exec = promisify(execFile)

function trial(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'trial-test-')))
  t.after(() => {
    for (const item of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (item.isDirectory()) chmodSync(join(item.parentPath, item.name), 0o700)
    }
    rmSync(root, { recursive: true })
  })
  const home = join(root, 'empty-home')
  const temp = join(root, 'temp')
  mkdirSync(home)
  mkdirSync(temp)
  const env: NodeJS.ProcessEnv = { HOME: home, TMPDIR: temp, PATH: '/usr/bin:/bin', SWITCHBOARD_MAC_BROWSERS: process.env.SWITCHBOARD_MAC_BROWSERS,
    CHROME: '/not-a-browser' }
  async function invoke(...args: string[]) {
    const result = await exec(process.execPath, ['experiments/order-trial/run.ts', ...args], { env, timeout: 35000 })
      .catch(error => error)
    assert.deepEqual(readdirSync(home), [])
    return result
  }
  async function blocked(...args: string[]) {
    const result = await invoke(...args)
    assert.equal(result.code, 1, result.stderr + result.stdout)
    assert.match(result.stderr, /BLOCKED/)
    assert.doesNotMatch(result.stdout, /UNVERIFIED/)
    assert.doesNotMatch(result.stdout, /http:\/\/127\.0\.0\.1:/)
    assert.deepEqual(readdirSync(temp), [])
    return result.stderr as string
  }
  return { root, temp, blocked, invoke, env }
}

async function fixture(t: TestContext, reply?: string) {
  const { root, temp, blocked, invoke, env } = trial(t)
  const { stdout } = await exec('/usr/bin/python3', ['-I', 'experiments/order-export/source.py'], {
    env: { TMPDIR: root, PATH: '/usr/bin:/bin' }, timeout: 12000,
  })
  const a = join(stdout.trim(), 'orders-start')
  const pkg = join(root, 'package')
  const manifest = join(root, 'source.json')
  const skill = 'skills/pstack-poteto-mode'
  mkdirSync(join(pkg, skill, 'playbooks'), { recursive: true })
  writeFileSync(join(pkg, skill, 'SKILL.md'), '---\nname: pstack-poteto-mode\ndescription: 合成入口\ndisable-model-invocation: true\n---\n合成拒答测试材料')
  writeFileSync(join(pkg, skill, 'worker.md'), '合成约定')
  const book = `${skill}/playbooks/bug-fix.md`
  writeFileSync(join(pkg, book), '合成手册')
  function declare(model: string, reviewer = 'lab/local-review') {
    writeFileSync(manifest, JSON.stringify([{ source: 'test/fixture', version: '1', entry: `${skill}/SKILL.md`,
      requirements: { [book]: { worker: `${skill}/worker.md`, roles: { 'bug-fix': model, reviewer } } },
    }]))
  }
  declare('lab/local-fix')
  const requests: string[] = []
  const ids = ['local-fix', 'local-review']
  const turns: { model: string; stream: boolean; tools: unknown[]; messages: { role: string; content: unknown }[] }[] = []
  const modes: { source: number[]; work: number[] } = { source: [], work: [] }
  const server = createServer(async (req, res) => {
    requests.push(`${req.method} ${req.url}`)
    if (req.method === 'GET' && req.url === '/v1/models') {
      return res.end(JSON.stringify({ data: ids.map(id => ({ id })) }))
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const request = await json(req) as typeof turns[number]
      turns.push(request)
      const mode = (pattern: string) => globSync(pattern, { cwd: temp }).map(path => statSync(join(temp, path)).mode & 0o777)
      modes.source.push(...mode('*/orders-start'), ...mode('*/orders-start/orders.js'))
      if (process.platform === 'darwin') modes.work.push(...mode('*/workbench/apfs-*/work/orders.js'))
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const chunk = (delta: object, finish_reason: string | null) => res.write('data: ' + JSON.stringify({
        id: 'text', object: 'chat.completion.chunk', model: request.model, created: 1, choices: [{ index: 0, delta, finish_reason }],
      }) + '\n\n')
      chunk({ role: 'assistant', content: reply }, null)
      chunk({}, 'stop')
      return res.end('data: [DONE]\n\n')
    }
    res.writeHead(404).end()
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server[Symbol.asyncDispose]())
  const address = server.address()
  assert(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}/v1`
  const args = (project = a, source = manifest) => [project, pkg, source, base, 'local-fix', 'local-fix', 'local-review']
  const run = (project?: string, source?: string) => blocked(...args(project, source))
  return { run, dispatch: () => invoke(...args()), temp, declare, requests, pkg, ids, turns, a, modes, env, manifest, server }
}

test('缺少显式角色 ID，不能默认选择模型或启动工作台', async t => {
  const { blocked } = trial(t)
  assert.match(await blocked(), /模型/)
})

test('拒绝非指定回环地址、缺省端口、命令及供应商参数', async t => {
  const { blocked } = trial(t)
  for (const url of ['http://localhost:123/v1', 'http://127.0.0.1/v1', 'http://127.0.0.1:65536/v1',
    'http://127.0.0.1:0/v1', 'http://127.0.0.1:123/v1?elsewhere']) {
    assert.match(await blocked('a', 'p', 'm', url, 'one', 'one', 'two'), /127\.0\.0\.1/)
  }
  assert.match(await blocked('a', 'p', 'm', 'http://127.0.0.1:123/v1', 'one', '!command', 'two'), /模型 ID/)
  assert.match(await blocked('a', 'p', 'm', 'http://127.0.0.1:123/v1', 'one', 'one', 'two', '--provider'), /显式指定/)
})

test('修复手册的角色未核实，不查询模型、不建工作', async t => {
  const { run, declare, requests } = await fixture(t)
  declare('本机配置的修复模型')
  assert.match(await run(), /bug-fix.*角色模型/)
  declare('lab/local-fix', 'lab/other-review')
  assert.match(await run(), /角色模型 reviewer lab\/other-review/)
  assert.deepEqual(requests, [])
})

test('来源清单不能混入交给模型的包', async t => {
  const { pkg, manifest, requests, run } = await fixture(t)
  const nested = join(pkg, 'manifest.json')
  writeFileSync(nested, readFileSync(manifest))
  assert.match(await run(undefined, nested), /清单.*包外/)
  assert.deepEqual(requests, [])
})

test('手册间 worker 路径冲突，在向模型发请求前阻断', async t => {
  const { manifest, requests, run } = await fixture(t)
  const sources = JSON.parse(readFileSync(manifest, 'utf8'))
  sources[0].requirements['other.md'] = { worker: 'other-worker.md' }
  writeFileSync(manifest, JSON.stringify(sources))
  assert.match(await run(), /工作者约定冲突/)
  assert.deepEqual(requests, [])
})

test('无原版 A 时不能接手其他目录', async t => {
  const { run, requests, pkg } = await fixture(t)
  assert.match(await run(pkg), /原版 A/)
  assert.deepEqual(requests, [])
})

test('声明的复核模型不在本机列表，只查指定列表，不启动工作或推理', async t => {
  const { run, requests, ids } = await fixture(t)
  ids.pop()
  const reason = await run()
  assert.match(reason, /缺少.*local-review/)
  assert.deepEqual(requests, ['GET /v1/models'])
})

test('指定回环在返回列表前断开时具名阻塞，不改用其他模型', async t => {
  const { run, server, requests } = await fixture(t)
  server.removeAllListeners('request').on('request', req => {
    requests.push(`${req.method} ${req.url}`)
    req.destroy()
  })
  assert.match(await run(), /本机模型列表/)
  assert.deepEqual(requests, ['GET /v1/models'])
})

test('受管浏览器不可读时不回退到 CHROME，不联网', async t => {
  const { run, requests, env, temp } = await fixture(t)
  if (process.platform === 'linux') {
    // Deny the CLI access to the managed runtime without touching its shared files.
    env.NODE_OPTIONS = `--permission --allow-fs-read="${process.cwd()}" --allow-fs-read="${join(temp, '..')}"`
    assert.match(await run(), /离线浏览器.*runtime\/browser/)
  } else {
    env.SWITCHBOARD_MAC_BROWSERS = undefined
    assert.match(await run(), /SWITCHBOARD_MAC_BROWSERS/)
  }
  assert.deepEqual(requests, [])
})

async function checkText(t: TestContext, reply: string) {
  const { dispatch, temp, requests, turns, a, modes } = await fixture(t, reply)
  const original = () => readdirSync(a).map(name => [name, readFileSync(join(a, name))])
  const before = original()
  const { code, stdout, stderr } = await dispatch()
  assert.equal(code, 3, stderr + stdout + JSON.stringify(readdirSync(temp)))
  assert.doesNotMatch(stdout + stderr, /UNVERIFIED|BLOCKED/)
  assert.match(stdout, /^EVIDENCE /m)
  const record = JSON.parse(stdout.split('EVIDENCE ')[1])
  assert.partialDeepStrictEqual(record, { kind: 'EVIDENCE', status: 'succeeded', method: { invoke: true },
    submission: null, revision: null, reviews: 0, events: 0 }, stdout + stderr)
  assert.match(record.reason, /未核实.*代码交付/)
  assert.equal(record.lastRun, record.runId)
  const entries = readdirSync(temp)
  assert.equal(entries.length, 1)
  assert.match(entries[0], /^order-trial-/)
  assert.equal(record.dir, join(temp, entries[0], 'workbench'))
  const db = new DatabaseSync(join(record.dir, 'board.sqlite'), { readOnly: true })
  try {
    const runs = db.prepare('SELECT id, taskId, output FROM runs').all()
    assert.equal(runs.length, 1)
    assert.deepEqual({ ...runs[0] }, { id: record.runId, taskId: record.taskId, output: reply })
    const resource = db.prepare('SELECT inputTree FROM run_resources WHERE runId=?').get(record.runId)
    assert.ok(typeof resource?.inputTree === 'string')
    const input = await readOrderTree(record.dir, record.runId, resource.inputTree)
    for (const [name, bytes] of input) assert.deepEqual(bytes, readFileSync(join(a, name)))
  } finally { db.close() }
  assert.deepEqual(requests, ['GET /v1/models', 'POST /v1/chat/completions'])
  assert.equal(turns[0].model, 'local-fix')
  assert.equal(turns[0].stream, true)
  assert.ok(turns[0].tools.length > 0)
  const system = turns[0].messages.filter(message => message.role === 'system' || message.role === 'developer')
  assert.match(JSON.stringify(system), /复用 lab\/local-fix/)
  assert.match(JSON.stringify(system), /lab\/local-review/)
  assert.match(JSON.stringify(system), /未核实异构/)
  const [user] = turns[0].messages.filter(message => message.role === 'user')
  const prompt = JSON.stringify(user.content)
  assert.match(prompt, /合成拒答测试材料/)
  assert.match(prompt, /订单/)
  assert.match(prompt, /390/)
  assert.match(prompt, /不上线/)
  assert.deepEqual(original(), before)
  assert.deepEqual(modes.source, [0o500, 0o400])
  if (process.platform === 'darwin') {
    assert.equal(modes.work.length, 2)
    assert.ok(modes.work.every(mode => mode & 0o200))
  }
  t.diagnostic(`${record.kind} ${record.runId} ${record.reason}，流式请求携带 ${turns[0].tools.length} 个工具`)
}

test('原生 Pi 一次收到显式方法和目标，保留纯文本拒答，不产生交付或后续动作', { timeout: 42000 },
  t => checkText(t, '拒绝执行。没有进行任何操作。'))

test('原生 Pi 仅返回文字分析，零工具事件也保留原文，不产生交付或后续动作', { timeout: 42000 },
  t => checkText(t, '只核对行数无法发现等量替换，还应逐项比较订单编号。'))
