import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import { promisify } from 'node:util'

const exec = promisify(execFile)

function trial(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'trial-test-')))
  t.after(() => rmSync(root, { recursive: true }))
  const home = join(root, 'empty-home')
  const temp = join(root, 'temp')
  mkdirSync(home)
  mkdirSync(temp)
  const env = { HOME: home, TMPDIR: temp, PATH: '/usr/bin:/bin', SWITCHBOARD_MAC_BROWSERS: process.env.SWITCHBOARD_MAC_BROWSERS,
    CHROME: '/not-a-browser' }
  async function blocked(...args: string[]) {
    const result = await exec(process.execPath, ['experiments/order-trial/run.ts', ...args], { env, timeout: 35000 })
      .catch(error => error)
    assert.equal(result.code, 1, result.stderr + result.stdout)
    assert.match(result.stderr, /BLOCKED/)
    assert.deepEqual(readdirSync(temp), [])
    assert.deepEqual(readdirSync(home), [])
    return result.stderr as string
  }
  return { root, temp, blocked, env }
}

async function fixture(t: TestContext) {
  const { root, temp, blocked, env } = trial(t)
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
  function declare(model: string) {
    writeFileSync(manifest, JSON.stringify([{ source: 'test/fixture', version: '1', entry: `${skill}/SKILL.md`,
      requirements: { [book]: { worker: `${skill}/worker.md`, roles: { 'bug-fix': model, reviewer: 'lab/local-review' } } },
    }]))
  }
  declare('lab/local-fix')
  const requests: string[] = []
  const ids = ['local-fix', 'local-review']
  const turns: { model: string; messages: { role: string; content: unknown }[] }[] = []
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
      modes.work.push(...mode('*/workbench/apfs-*/work/orders.js'))
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const chunk = (delta: object, finish_reason: string | null) => res.write('data: ' + JSON.stringify({
        id: 'refusal', object: 'chat.completion.chunk', model: request.model, created: 1, choices: [{ index: 0, delta, finish_reason }],
      }) + '\n\n')
      chunk({ role: 'assistant', content: '拒绝执行。没有进行任何操作。' }, null)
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
  const run = (project = a) => blocked(project, pkg, manifest, base, 'local-fix', 'local-fix', 'local-review')
  return { run, declare, requests, pkg, ids, turns, a, modes, env }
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

test('缺少受管浏览器资源时不回退到 CHROME，不联网', async t => {
  const { run, requests, env } = await fixture(t)
  env.SWITCHBOARD_MAC_BROWSERS = undefined
  assert.match(await run(), /SWITCHBOARD_MAC_BROWSERS/)
  assert.deepEqual(requests, [])
})

test('原生 Pi 一次收到显式方法和目标，纯文本拒答不产生交付或后续动作', { timeout: 42000 }, async t => {
  const { run, requests, turns, a, modes } = await fixture(t)
  const original = () => readdirSync(a).map(name => [name, readFileSync(join(a, name))])
  const before = original()
  const reason = await run()
  assert.match(reason, /未交回代码/)
  assert.match(reason, /"submission":null/)
  assert.match(reason, /"reviews":0/)
  assert.match(reason, /"events":0/)
  assert.deepEqual(requests, ['GET /v1/models', 'POST /v1/chat/completions'])
  assert.equal(turns[0].model, 'local-fix')
  const [user] = turns[0].messages.filter(message => message.role === 'user')
  const prompt = JSON.stringify(user.content)
  assert.match(prompt, /合成拒答测试材料/)
  assert.match(prompt, /订单/)
  assert.match(prompt, /390/)
  assert.match(prompt, /不上线/)
  assert.deepEqual(original(), before)
  assert.deepEqual(modes.source, [0o500, 0o400])
  assert.equal(modes.work.length, 2)
  assert.ok(modes.work.every(mode => mode & 0o200))
  t.diagnostic(`${reason.trim()} ${JSON.stringify(modes)}`)
})
