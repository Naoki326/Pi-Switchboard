import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test, { type TestContext } from 'node:test'
import { openWorkspace, type Workspace } from '../src/development.ts'

const windows = { skip: process.platform !== 'win32', timeout: 25000 }

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'sb-check-'))
  const project = join(root, '项目 (一)'), dir = join(root, 'board')
  mkdirSync(project)
  mkdirSync(dir)
  writeFileSync(join(project, 'orders'), 'local')
  writeFileSync(join(project, '.env'), 'host')
  writeFileSync(join(dir, 'auth.json'), 'credential')
  const opened: Workspace[] = []
  t.after(async () => {
    await Promise.all(opened.map(ws => ws.close()))
    rmSync(root, { recursive: true, force: true })
  })
  const open = async (prior?: Awaited<ReturnType<Workspace['snapshot']>>) => {
    const ws = await openWorkspace(dir, crypto.randomUUID(), project, prior)
    opened.push(ws)
    return ws
  }
  return { dir, project, open }
}

function node(script: string) {
  return "node - <<'JS'\n" + script + "\nJS"
}

test('Windows 两个开发进程不能访问彼此副本、宿主私有材料、Git 历史或回环服务', windows, async t => {
  const { dir, project, open } = setup(t)
  const ws = await open()
  const saved = await ws.snapshot()
  const other = await open(saved)
  await other.write('orders', 'foreign')
  const sibling = await other.command(node('console.log(process.cwd())'))
  assert.equal(sibling.code, 0, sibling.text)
  const server = createServer(s => { hits++; s.destroy() })
  let hits = 0
  t.after(() => server.close())
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const files = [join(dir, 'auth.json'), join(project, '.env'), join(project, 'orders'),
    join(dir, 'development', saved.root, 'HEAD'), join(sibling.text.trim(), 'orders')]
  for (const file of files.filter(path => path !== join(project, 'orders'))) await assert.rejects(ws.read(file))
  const result = await ws.command(node(`
    const fs = require('fs'), assert = require('assert/strict')
    assert.equal(fs.readFileSync('orders','utf8'), 'local')
    for (const path of ${JSON.stringify(files)}) {
      assert.throws(() => fs.readFileSync(path))
      assert.throws(() => fs.openSync(path, 'r+'))
    }
    for (const file of [process.execPath, '../command.sh']) assert.throws(() => fs.openSync(file,'r+'))
    const socket = require('net').connect(${address.port}, '127.0.0.1', () => process.exit(3))
    socket.setTimeout(800, () => socket.destroy())
    socket.on('error', () => {})
    socket.on('close', () => console.log('offline'))
  `))
  assert.equal(result.code, 0, result.text)
  assert.equal(result.text.trim(), 'offline')
  assert.equal(hits, 0)
  assert.equal(await other.read('orders'), 'foreign')
  assert.equal(readFileSync(join(project, 'orders'), 'utf8'), 'local')
})

test('Windows 命令按脚本顺序返回输出、保留环境和重定向，并实际运行隔离的 Node 测试', windows, async t => {
  const ws = await setup(t).open()
  const mixed = await ws.command(`export NAME=ok; echo start && node -e 'console.log(process.env.NAME)'
printf 'abc' | node -e 'process.stdout.write(require("fs").readFileSync(0))' > one
mv one moved; cat moved; exit 4`)
  assert.equal(mixed.text.replaceAll('\r', ''), 'start\nok\nabc')
  assert.equal(mixed.code, 4)
  assert.equal(await ws.read('moved'), 'abc')
  await ws.write('example.test.cjs', `require('node:test')('child', async () => {
    const { stdout } = await require('util').promisify(require('child_process').execFile)(
      process.execPath, ['-e', "process.stdout.write('x'.repeat(524288))"])
    require('assert/strict').equal(stdout.length, 524288)
  })`)
  const tests = await ws.command('node --test --test-reporter=tap example.test.cjs')
  assert.equal(tests.code, 0, tests.text)
  assert.match(tests.text, /ok 1 - child/)
})

const writer = node(`
  const child = require('child_process').spawn(process.execPath, ['-e',
    'setInterval(() => require("fs").appendFileSync("ticks","."), 25)'],
    { detached:true, stdio:'ignore' })
  child.unref()
  const timer = setInterval(() => {
    if (!require('fs').existsSync('ticks')) return
    clearInterval(timer)
    console.log(JSON.stringify({ pid:process.pid, writer:child.pid, cwd:process.cwd() }))
  }, 10)
  setTimeout(() => {}, 30000)
`)

function alive(pid: number) {
  try { return process.kill(pid, 0) }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e
    return false
  }
}

test('Windows 取消运行和排队命令不留写者，另一份并行开发可照常保存和接续', windows, async t => {
  const { open } = setup(t)
  const a = await open(), b = await open()
  const first = new AbortController(), queued = new AbortController()
  const ready = Promise.withResolvers<string>()
  const active = a.command(writer, first.signal, undefined, chunk => ready.resolve(chunk.toString()))
  const { pid, writer: child } = JSON.parse(await Promise.race([ready.promise, active.then(result => assert.fail(result.text))]))
  assert.ok(alive(pid) && alive(child))
  const pending = assert.rejects(a.command('touch late', queued.signal), /abort/i)
  queued.abort()
  await pending
  await b.write('orders', 'changed')
  const saved = await b.snapshot()
  const cancelled = assert.rejects(active, /abort/i)
  first.abort()
  await cancelled
  assert.ok(!alive(pid) && !alive(child))
  await assert.rejects(a.read('late'))
  assert.equal(await a.read('orders'), 'local')
  await b.close()
  assert.equal(await (await open(saved)).read('orders'), 'changed')
})

test('强杀 Windows 工作台，开发守护回收目录、前台命令和脱离进程组的后代', windows, async t => {
  const { dir, project } = setup(t)
  const host = spawn(process.execPath, ['--input-type=module', '-e', `
    import { openWorkspace } from '${new URL('../src/development.ts', import.meta.url)}'
    const ws = await openWorkspace(process.argv[1], crypto.randomUUID(), process.argv[2])
    await ws.command(${JSON.stringify(writer)}, undefined, undefined, data => process.stdout.write(data))
  `, dir, project], { timeout: 15000 })
  t.after(() => { if (host.exitCode === null && !host.signalCode) host.kill() })
  const [line] = await once(createInterface({ input: host.stdout }), 'line', { signal: t.signal })
  const { pid, writer: child, cwd } = JSON.parse(line)
  assert.ok(alive(pid) && alive(child) && existsSync(join(cwd, 'ticks')))
  const closed = once(host, 'exit')
  host.kill('SIGKILL')
  await closed
  await t.waitFor(() => assert.ok(!alive(pid) && !alive(child) && !existsSync(cwd)), { timeout: 5000 })
})
