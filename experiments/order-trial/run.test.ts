import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  const env = { HOME: home, TMPDIR: temp, PATH: '/usr/bin:/bin' }
  async function blocked(...args: string[]) {
    const result = await exec(process.execPath, ['experiments/order-trial/run.ts', ...args], { env, timeout: 35000 })
      .catch(error => error)
    assert.equal(result.code, 1, result.stderr + result.stdout)
    assert.match(result.stderr, /BLOCKED/)
    assert.deepEqual(readdirSync(temp), [])
    assert.deepEqual(readdirSync(home), [])
    return result.stderr as string
  }
  return { root, blocked }
}

async function fixture(t: TestContext) {
  const { root, blocked } = trial(t)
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
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    if (req.method === 'GET' && req.url === '/v1/models') {
      return res.end(JSON.stringify({ data: ids.map(id => ({ id })) }))
    }
    res.writeHead(404).end()
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server[Symbol.asyncDispose]())
  const address = server.address()
  assert(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}/v1`
  const run = (project = a) => blocked(project, pkg, manifest, base, 'local-fix', 'local-fix', 'local-review')
  return { run, declare, requests, pkg, ids }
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
