import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { openWorkspace, type Workspace } from '../src/development.ts'
import { linuxRuntime } from '../src/linux-runtime.ts'

const overlay = { skip: !['win32', 'linux'].includes(process.platform) }

async function fixture(t: TestContext) {
  const parent = join(process.cwd(), '.scratch')
  await mkdir(parent, { recursive: true })
  const project = await realpath(await mkdtemp(join(parent, 'cleanup-')))
  const dir = join(project, '.switchboard')
  execFileSync('git', ['init', '-q'], { cwd: project })
  await writeFile(join(project, 'source'), 'base')
  const seed = await openWorkspace(dir, crypto.randomUUID(), project)
  const selected = await seed.snapshot().finally(seed.close)
  const opened: Workspace[] = []
  t.after(async () => {
    await Promise.all(opened.map(ws => ws.close()))
    await rm(project, { recursive: true })
  })
  async function open(prior = selected) {
    const ws = await openWorkspace(dir, crypto.randomUUID(), project, prior)
    opened.push(ws)
    return ws
  }
  return { open, dir, project, selected, ...await linuxRuntime(project) }
}

// A real grandchild keeps appending until its PID namespace goes away. The
// deadline bounds a failed cleanup test; successful stops do not wait for it.
function writer(tag: string) {
  return `node -e '
    const fs = require("fs")
    function tick() { fs.appendFileSync("ticks", ".") }
    tick(); setInterval(tick, 30); setTimeout(() => process.exit(42), 15000)
    console.log(fs.readFileSync("/proc/self/mountinfo", "utf8").split("\\n").find(s => s.includes(" /work ")))
  ' ${tag} & wait $!`
}

function writing(ws: Workspace, signal?: AbortSignal) {
  const tag = crypto.randomUUID()
  const ready = Promise.withResolvers<string>()
  let output = ''
  const result = ws.command(writer(tag), signal, undefined, chunk => {
    output += chunk
    if (output.includes('\n')) ready.resolve(output.trim())
  })
  result.then(r => ready.reject(Error(`写入未启动：${r.code} ${output}`)), ready.reject)
  return { tag, ready: ready.promise, result }
}

// Scope every observation to this command and its actual kernel mount. Other
// workspaces may be running (or opening and closing) on the same machine.
function observe(run: Awaited<ReturnType<typeof linuxRuntime>>['run'], tag: string, mount: string) {
  assert.match(mount, / - overlay /)
  const layer = (name: string) => posix.dirname(mount.match(new RegExp(`${name}dir=([^, ]+)`))![1].replace(/^\/oldroot/, ''))
  const upper = layer('upper'), lower = layer('lower')
  const state = async () => {
    const { stdout } = await run('/var/lib/pi-switchboard/runtime/bin/node', '-e', `
      const fs = require('fs')
      const [prefix, suffix, upper, lower] = process.argv.slice(1)
      const exists = fs.existsSync
      const host = fs.readlinkSync('/proc/self/ns/mnt')
      let processes = 0, mounts = 0, blocked
      for (const pid of fs.readdirSync('/proc').filter(p => /^\\d+$/.test(p))) {
        try {
          const path = '/proc/' + pid
          if (fs.readFileSync(path + '/cmdline').includes(prefix + suffix)) {
            processes++
            if (fs.readFileSync(path + '/wchan', 'utf8') === 'wait_for_partner') blocked = path
          }
          if (fs.readlinkSync(path + '/ns/mnt') === host) continue
          if (fs.readFileSync(path + '/mountinfo').includes(upper + '/')) mounts++
        } catch (e) {
          // A process exiting between readdir and open loses its mount namespace.
          if (!['ENOENT', 'ESRCH', 'EACCES', 'EINVAL'].includes(e.code)) throw e
        }
      }
      console.log(JSON.stringify({ processes, mounts, upper: exists(upper), lower: exists(lower), blocked }))`,
    tag.slice(0, 8), tag.slice(8), upper, lower)
    return JSON.parse(stdout)
  }
  async function assertActive() {
    const before = await state()
    assert.ok(before.processes >= 3 && before.mounts >= 3 && before.upper && before.lower, JSON.stringify(before))
  }
  async function waitForFifo() {
    const deadline = Date.now() + 5000
    do {
      const { blocked, mounts } = await state()
      if (blocked && mounts) {
        // On regression only, open the other end in this exact mount so teardown can finish.
        return () => run('/bin/bash', '-c', 'exec 3<>"$1"', 'release', `${blocked}/root/work/${tag}`)
      }
      await delay(50)
    } while (Date.now() < deadline)
    assert.fail('文件工具没有在 FIFO 上等待对端')
  }
  return { upper, lower, state, assertActive, waitForFifo }
}

test('关闭能停止已挂载且在无对端 FIFO 上阻塞的文件读取和写入', overlay, async t => {
  const { open, run } = await fixture(t)
  for (const operation of ['read', 'write']) {
    const ws = await open()
    const fifo = crypto.randomUUID()
    const mount = await ws.command(`mkfifo ${fifo} && grep ' /work ' /proc/self/mountinfo`)
    const probe = observe(run, fifo, mount.text)
    const pending = operation === 'read' ? ws.readFile(fifo) : ws.write(fifo, Buffer.alloc(1024 * 1024))
    const stopped = assert.rejects(pending, /aborted/)
    const unblock = await probe.waitForFifo()
    const closed = Promise.all([ws.close(), stopped])
    const done = await Promise.race([closed.then(() => true), delay(5000, false, { ref: false })])
    if (!done) await unblock()
    await closed
    assert.ok(done, '关闭仍在等文件工具')
    assert.deepEqual(await probe.state(), { processes: 0, mounts: 0, upper: false, lower: false })
  }
})

test('直接关闭停止活跃命令并释放挂载，共享基线保留到同源执行保存并关闭', overlay, async t => {
  const { open, run } = await fixture(t)
  const [a, b] = await Promise.all([open(), open()])
  const active = writing(a)
  const probe = observe(run, active.tag, await active.ready)
  await probe.assertActive()
  for (const root of [probe.upper, probe.lower]) {
    await assert.rejects(run('/usr/bin/flock', '--exclusive', '--nonblock', root, '/usr/bin/true'), { code: 1 })
  }
  const queued = assert.rejects(a.command('touch queued'), /aborted/)
  const closed = a.close()
  assert.equal(await Promise.race([closed.then(() => true), delay(5000, false, { ref: false })]), true, '关闭仍在等写入进程')
  await Promise.all([queued, assert.rejects(active.result, /aborted/)])
  assert.deepEqual(await probe.state(), { processes: 0, mounts: 0, upper: false, lower: true })
  assert.equal(await b.read('source'), 'base')
  await b.write('source', 'saved')
  assert.deepEqual(await b.command('cat source'), { code: 0, text: 'saved' })
  const saved = await b.snapshot()
  await b.close()
  assert.deepEqual(await probe.state(), { processes: 0, mounts: 0, upper: false, lower: false })
  assert.equal(await (await open(saved)).read('source'), 'saved')
})

test('取消排队的命令不等前一挂载、不补执行；取消写入后仍能使用同一副本', overlay, async t => {
  const { open, run } = await fixture(t)
  const ws = await open()
  const first = new AbortController(), second = new AbortController()
  const active = writing(ws, first.signal)
  const probe = observe(run, active.tag, await active.ready)
  const read = ws.read('ticks')
  const queued = ws.command('touch unwanted', second.signal)
  const cancelled = assert.rejects(queued, /aborted/)
  second.abort()
  try {
    assert.equal(await Promise.race([cancelled.then(() => true), delay(3000, false, { ref: false })]), true)
    assert.ok((await probe.state()).mounts > 0)
    // File tools must not mount the same upper while the writer is running.
    assert.equal(await Promise.race([read.then(() => true), delay(300, false)]), false)
  } finally {
    first.abort()
    await assert.rejects(active.result, /aborted/)
  }
  const ticks = await read
  assert.deepEqual(await probe.state(), { processes: 0, mounts: 0, upper: true, lower: true })
  assert.match(ticks, /^\.+$/)
  assert.equal((await ws.command('test ! -e unwanted')).code, 0)
  // Expire during launcher startup, before the project shell can run.
  await assert.rejects(ws.command(': > late', undefined, 0.001), /timeout:0.001/)
  assert.equal((await ws.command('test ! -e late')).code, 0)
  assert.equal(await ws.read('ticks'), ticks)
  await ws.close()
  assert.deepEqual(await probe.state(), { processes: 0, mounts: 0, upper: false, lower: false })
})

async function crashOwner(t: TestContext, fifo?: string) {
  const { open, run, dir, project, selected, history } = await fixture(t)
  const tag = fifo ?? crypto.randomUUID()
  const owner = spawn(process.execPath, ['--input-type=module', '-e', `
    import { openWorkspace } from './src/development.ts'
    const [dir, project, revision, target, script, fifo] = process.argv.slice(1)
    const ws = await openWorkspace(dir, crypto.randomUUID(), project, JSON.parse(revision))
    await ws.command('ln -s "' + target + '" external')
    process.stdin.resume().on('end', () => { throw Error('owner crash') })
    if (fifo) {
      const mount = await ws.command('mkfifo ' + fifo + " && grep ' /work ' /proc/self/mountinfo")
      process.stdout.write(mount.text)
      await ws.write(fifo, Buffer.alloc(1024 * 1024))
    } else await ws.command(script, undefined, undefined, chunk => process.stdout.write(chunk))
  `, dir, project, JSON.stringify(selected), history, writer(tag), fifo ?? ''])
  t.after(() => { owner.stdin.end() })
  let error = ''
  owner.stderr.on('data', data => { error += data })
  const exit = once(owner, 'close')
  const [line] = await Promise.race([once(owner.stdout, 'data'), exit.then(() => { throw Error(error) })])
  const probe = observe(run, tag, line.toString())
  const unblock = fifo ? await probe.waitForFifo() : await probe.assertActive()
  assert.equal((await run('/usr/bin/cat', probe.upper + '/work/external/source')).stdout, 'base')
  owner.stdin.end()
  assert.equal((await exit)[0], 1)
  assert.match(error, /Error: owner crash/)
  const deadline = Date.now() + 5000
  const gone = { processes: 0, mounts: 0, upper: false, lower: false }
  let state = await probe.state()
  while ((state.processes || state.mounts || state.upper || state.lower) && Date.now() < deadline) {
    await delay(50)
    state = await probe.state()
  }
  if (unblock && state.blocked) await unblock()
  assert.deepEqual(state, gone)
  assert.equal(await readFile(join(project, 'source'), 'utf8'), 'base')
  assert.equal(await (await open()).read('source'), 'base')
}

test('创建者在写入时崩溃：回收进程、挂载与两层目录，不跟随外部链接，可重新接续', overlay, t => crashOwner(t))
test('创建者在文件工具等待 FIFO 对端时崩溃，回收进程、挂载与两层目录', overlay, t => crashOwner(t, crypto.randomUUID()))

test('正常结束和命令失败都不留下后台写入者与挂载', overlay, async t => {
  const { open, run } = await fixture(t)
  for (const code of [0, 29]) {
    const ws = await open()
    const tag = crypto.randomUUID()
    const result = await ws.command(`read -r mount < <(${writer(tag)}); echo "$mount"; exit ${code}`)
    assert.equal(result.code, code)
    const probe = observe(run, tag, result.text)
    assert.deepEqual(await probe.state(), { processes: 0, mounts: 0, upper: true, lower: true })
    const ticks = await ws.read('ticks')
    assert.match(ticks, /^\.+$/)
    await delay(100)
    assert.equal(await ws.read('ticks'), ticks)
    await ws.close()
    assert.deepEqual(await probe.state(), { processes: 0, mounts: 0, upper: false, lower: false })
  }
})

test('首次建库时 Git 写入失败：已挂载的副本与临时基线释放，同一起点可再打开', overlay, async t => {
  const { dir, project, run } = await fixture(t)
  await writeFile(join(project, '.gitattributes'), 'source filter=fail\n')
  const id = crypto.randomUUID()
  const store = join(dir, 'development', id)
  execFileSync('git', ['init', '-q', '--bare', store])
  const config = (key: string, value: string) => execFileSync('git', ['--git-dir=' + store, 'config', key, value])
  config('filter.fail.required', 'true')
  config('filter.fail.clean', `grep ' /work ' /proc/self/mountinfo > /history/mount; echo ${id} >&2; exit 1`)
  await assert.rejects(openWorkspace(dir, id, project), /clean filter.*failed/)
  const probe = observe(run, id, await readFile(join(store, 'mount'), 'utf8'))
  assert.deepEqual(await probe.state(), { processes: 0, mounts: 0, upper: false, lower: false })
  const retry = await openWorkspace(dir, crypto.randomUUID(), project)
  try { assert.equal(await retry.read('source'), 'base') }
  finally { await retry.close() }
})
