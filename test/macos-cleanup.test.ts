import assert from 'node:assert/strict'
import processes, { fork, spawnSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { openWorkspace } from '../src/development.ts'
import type { Revision } from '../src/model.ts'

const mac = { skip: process.platform !== 'darwin', timeout: 20000 }
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sb78-')))
  const dir = join(root, 'board'), project = join(root, 'project')
  await Promise.all([mkdir(dir), mkdir(project)])
  await writeFile(join(project, 'source'), 'start')
  const seed = await openWorkspace(dir, crypto.randomUUID(), project)
  const start = await seed.snapshot().finally(seed.close)
  const durable = await readdir(dir)
  const active = new Set<() => Promise<void>>()
  const open = async (revision: Revision = start) => {
    const box = await openWorkspace(dir, crypto.randomUUID(), project, revision)
    active.add(box.close)
    return box
  }
  t.after(async () => {
    await Promise.all([...active].map(close => close()))
    await rm(root, { recursive: true, force: true })
  })
  return { dir, project, start, open, durable }
}

// The detached writer has its own expiry, even if the cleanup under test fails.
const writing = (exit = '') => `exec node -e '
  const p = require("node:child_process").spawn(process.execPath, ["-e", \`
    const fs = require("node:fs")
    setInterval(() => fs.appendFileSync("ticks", "."), 25)
    setTimeout(() => process.exit(91), 3500)
  \`], {detached:true, stdio:"ignore"})
  const timer = setInterval(() => {
    if (require("node:fs").existsSync("ticks")) {
      clearInterval(timer)
      console.log(process.pid, p.pid)
      ${exit}
    }
  }, 10)
  setTimeout(() => process.exit(92), 3800)
'`

const writer = writing()

function live(pids: string) {
  assert.match(pids, /^\d+ \d+$/)
  const ps = spawnSync('/bin/ps', ['-p', pids.replace(' ', ','), '-o', 'pid='], { timeout: 1000, encoding: 'utf8' })
  assert.ok(!ps.error && !ps.stderr && (ps.status === 0 || ps.status === 1))
  return ps.stdout.trim().split(/\s+/).filter(Boolean)
}

test('创建中检出缺失树失败，不留临时占用；同一起点可重开、正常运行和关闭', mac, async t => {
  const { dir, start, durable, open } = await fixture(t)
  await assert.rejects(open({ ...start, tree: '0'.repeat(40) }), /APFS 存储失败.*接续版本/)
  assert.deepEqual(await readdir(dir), durable)
  const box = await open()
  const work = (await box.command('pwd')).text.trim()
  assert.ok((await stat(work)).isDirectory())
  assert.deepEqual(await box.command('cat source'), { code: 0, text: 'start' })
  await box.close()
  await assert.rejects(stat(work), { code: 'ENOENT' })
  assert.deepEqual(await readdir(dir), durable)
})

test('并行初始化失败只回收新库，已有版本可继续读取', mac, async t => {
  const { dir, project, start, open } = await fixture(t)
  const histories = join(dir, 'development')
  const before = await readdir(histories)
  const previous = process.env.SWITCHBOARD_MAC_BROWSERS
  try {
    process.env.SWITCHBOARD_MAC_BROWSERS = join(dir, 'missing-browsers')
    await Promise.all([undefined, start].map(prior => assert.rejects(
      openWorkspace(dir, crypto.randomUUID(), project, prior), /沙盒初始化失败.*ENOENT.*missing-browsers/)))
  } finally {
    if (previous === undefined) delete process.env.SWITCHBOARD_MAC_BROWSERS
    else process.env.SWITCHBOARD_MAC_BROWSERS = previous
  }
  assert.deepEqual(await readdir(histories), before)
  const again = await open()
  assert.equal(await again.read('source'), 'start')
  assert.deepEqual(await again.snapshot(), start)
})

test('工作台初始化保存失败时也释放已经打开的副本，不等服务退出', mac, async t => {
  const { launch, prepare, waitRun } = await import('./fixture.ts')
  const { DatabaseSync } = await import('node:sqlite')
  const root = await mkdtemp(join(tmpdir(), 'sb78-init-'))
  const dir = join(root, 'board')
  const app = await launch(dir, { preload: new URL('data:text/javascript,process.once("disconnect",()=>setTimeout(()=>process.exit(1),2000).unref())') })
  t.after(async () => { try { await app.close() } finally { await rm(root, { recursive: true, force: true }) } })
  const { projectId, agentId } = await prepare(app)
  const marker = crypto.randomUUID()
  await writeFile(join(app.project, marker), 'only original should remain')
  await app.request('/tasks', { goal: '初始化失败', projectId })
  // Fault injection only: observe the Run and actual copies, not database rows.
  const db = new DatabaseSync(join(dir, 'board.sqlite'))
  try { db.exec(`CREATE TRIGGER no_save BEFORE INSERT ON revisions BEGIN SELECT RAISE(ABORT,'fixture full'); END`) }
  finally { db.close() }
  const { id } = await app.request('/tasks/1/runs', { requestId: 'init', agentId })
  const run = await waitRun(app, id, r => r.status === 'failed')
  assert.match(run.error ?? '', /fixture full/)
  const paths = await readdir(dir, { recursive: true })
  assert.equal(paths.filter(name => name.endsWith('/' + marker)).length, 0)
  assert.equal(await readFile(join(app.project, marker), 'utf8'), 'only original should remain')
})

// Inject a host Python outage only after the real detached writer is live.
async function interruptScan(t: TestContext, persistent: boolean) {
  const { open, dir } = await fixture(t)
  const marker = join(dir, 'python-offline')
  const preload = `
    import cp from 'node:child_process'
    import { existsSync, unlinkSync } from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const marker = ${JSON.stringify(marker)}
    const run = cp.execFileSync
    cp.execFileSync = (file, ...args) => {
      if (file === '/usr/bin/python3' && existsSync(marker)) {
        if (!${persistent}) unlinkSync(marker)
        throw Error('ETIMEDOUT')
      }
      return run(file, ...args)
    }
    syncBuiltinESMExports()`
  const launch = processes.fork
  t.mock.method(processes, 'fork', (file: URL, args: string[], options: import('node:child_process').ForkOptions) =>
    launch(file, args, { ...options, execArgv: ['--import', 'data:text/javascript,' + encodeURIComponent(preload)] }))
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const box = await open()
  const stop = new AbortController()
  const ready = Promise.withResolvers<string>()
  const done = box.command(writer, stop.signal, 5, data => ready.resolve(data.toString().trim()))
  const pids = await Promise.race([ready.promise, done.then(() => { throw Error('未启动写入') })])
  assert.equal(live(pids).length, 2)
  await writeFile(marker, '')
  const at = performance.now()
  stop.abort()
  try {
    if (persistent) await assert.rejects(done, /沙盒进程回收未能确认/)
    else {
      await assert.rejects(done, { name: 'AbortError' })
      assert.ok(performance.now() - at < 2500, '必须在写入者自行过期前完成回收')
      assert.deepEqual(live(pids), [])
    }
  } finally {
    if (live(pids).length) await delay(4000) // bounded self-expiry, never signal by PID
    assert.deepEqual(live(pids), [])
  }
}

test('取消时一次身份扫描超时仍回收独立写入者', mac, t => interruptScan(t, false))
test('取消时持续身份扫描失败不能误报正常取消', mac, t => interruptScan(t, true))

test('命令非零退出保留退出码，后台写入者已回收，关闭后无临时占用', mac, async t => {
  const { dir, durable, open } = await fixture(t)
  const box = await open()
  const { code, text } = await box.command(writing('process.exit(23)'))
  assert.equal(code, 23)
  const pids = text.trim()
  const after = live(pids)
  t.diagnostic(`exit ${code}: ${pids} -> ${JSON.stringify(after)}`)
  assert.deepEqual(after, [])
  await box.close()
  assert.deepEqual(await readdir(dir), durable)
})

test('命令进行中关闭副本，返回前结束命令和独立进程组写入者', mac, async t => {
  const { open, dir, durable } = await fixture(t)
  const box = await open()
  const ready = Promise.withResolvers<string>()
  const done = box.command(writer, undefined, 5, data => ready.resolve(data.toString().trim()))
  const result = done.then(() => 'finished', error => error.message)
  const pids = await Promise.race([ready.promise, result.then(reason => { throw Error(reason) })])
  assert.equal(live(pids).length, 2)
  const at = performance.now()
  await Promise.all([box.close(), box.close()])
  const after = live(pids)
  t.diagnostic(`close ${pids} -> ${JSON.stringify(after)}, ${Math.round(performance.now() - at)} ms`)
  const reason = await result
  assert.deepEqual(after, [])
  assert.match(reason, /aborted|关闭/i)
  assert.deepEqual(await readdir(dir), durable)
  await assert.rejects(box.snapshot())
})

test('创建者被 SIGKILL，命令与写入子进程退出，回收副本后能接续已保存版本', mac, async t => {
  const { dir, project, start, durable, open } = await fixture(t)
  const child = fork(new URL('./macos-creator.ts', import.meta.url), [dir, project, JSON.stringify(start), writer], {
    env: { PATH: '/usr/bin:/bin' }, execArgv: [], timeout: 10000,
  })
  const exit = once(child, 'exit')
  const [{ work, pids }] = await Promise.race([once(child, 'message'), exit.then(() => { throw Error('创建夹具失败') })])
  assert.ok((await stat(work)).isDirectory())
  assert.equal(live(pids).length, 2)
  const at = performance.now()
  child.send('crash')
  assert.deepEqual(await exit, [null, 'SIGKILL'])
  while (performance.now() - at < 1500 && (await readdir(dir)).length > durable.length) await delay(25)
  const after = live(pids)
  const remaining = (await readdir(dir)).length - durable.length
  t.diagnostic(`SIGKILL ${pids} -> ${JSON.stringify(after)}, ${Math.round(performance.now() - at)} ms, temporary=${remaining}`)
  if (after.length) await delay(4000) // bounded self-expiry is cleanup only, not a pass
  assert.deepEqual(after, [])
  assert.deepEqual(await readdir(dir), durable)
  await assert.rejects(stat(work), { code: 'ENOENT' })
  const again = await open()
  assert.deepEqual(await again.command('cat source'), { code: 0, text: 'start' })
  await again.close()
})

test('同源取消只停止本次写入，不跟随外链；另一份可继续执行、保存并重开', mac, async t => {
  const { dir, project, open, durable } = await fixture(t)
  const [a, b] = await Promise.all([open(), open()])
  const temporary = async () => (await readdir(dir)).filter(name => !durable.includes(name))
  const together = await temporary()
  const path = (await a.command('pwd')).text.trim()
  assert.equal((await a.command(`ln -s '${project.replaceAll("'", "'\\''")}' external`)).code, 0)
  const stop = new AbortController()
  const ready = Promise.withResolvers<string>()
  const done = a.command(writer, stop.signal, 5, data => ready.resolve(data.toString().trim()))
  const pids = await Promise.race([ready.promise, done.then(() => { throw Error('未启动写入') })])
  assert.equal(live(pids).length, 2)
  const ticks = async () => (await stat(join(path, 'ticks'))).size
  const before = await ticks()
  const other = b.command('printf saved > source && sleep 0.4 && cat source')
  await delay(120)
  stop.abort()
  await assert.rejects(done, { name: 'AbortError' })
  const stopped = await ticks()
  assert.ok(stopped > before)
  assert.deepEqual(live(pids), [])
  assert.deepEqual(await other, { code: 0, text: 'saved' })
  await delay(150)
  assert.equal(await ticks(), stopped)
  await a.close()
  await assert.rejects(stat(path), { code: 'ENOENT' })
  const remaining = await temporary()
  assert.equal(remaining.length, together.length - 1)
  assert.ok(remaining.every(name => together.includes(name)))
  assert.equal(await readFile(join(project, 'source'), 'utf8'), 'start')
  assert.equal(await b.read('source'), 'saved')
  await b.write('result', 'ok')
  assert.deepEqual(await b.command('cat result'), { code: 0, text: 'ok' })
  const revision = await b.snapshot()
  assert.deepEqual(revision.files, ['result', 'source'])
  const commit = await b.commit(78, revision)
  await b.close()
  assert.deepEqual(await temporary(), [])
  const next = await open({ ...revision, commit })
  assert.equal(await next.read('source'), 'saved')
  assert.ok(await next.contains(commit, 'result', 'ok'))
  await next.close()
  assert.deepEqual(await temporary(), [])
  t.diagnostic(`cancel ${pids} -> [], ticks ${before} -> ${stopped} -> ${stopped}, temporary ${together.length} -> ${remaining.length} -> 0, commit=${commit}`)
})
