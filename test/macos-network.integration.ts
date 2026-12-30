import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { macosSandbox } from '../src/macos-sandbox.ts'

const skip = process.platform !== 'darwin' && '需要 macOS 原生沙盒'

async function fixture(t: TestContext) {
  const root = mkdtempSync('/private/tmp/sb69-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const runs = await Promise.all(['a', 'b'].map(async id => {
    const work = join(root, id)
    mkdirSync(work)
    const box = await macosSandbox(work, dirname(process.execPath))
    return { work, box, id }
  }))
  return { root, runs }
}

test('两次执行各自通过专属 Unix socket 获取自己的 HTTP 页面', { skip }, async t => {
  const { runs } = await fixture(t)
  await Promise.all(runs.map(async ({ id, box }) => {
    const result = await box.command(`node -e '
      const http = require("node:http")
      const socketPath = process.cwd() + "/page.sock"
      const server = http.createServer((req, res) => res.end("<p>${id}</p>"))
      server.listen(socketPath, () => http.get({socketPath, agent:false}, res => {
        res.pipe(process.stdout)
        res.on("end", () => server.close())
      }))
    '`)
    assert.deepEqual(result, { code: 0, text: `<p>${id}</p>` })
  }))
})

async function page(socketPath: string) {
  return new Promise<string>((resolve, reject) => {
    http.get({ socketPath, agent: false, signal: AbortSignal.timeout(500) }, res => {
      res.once('data', data => resolve(data.toString()))
    }).on('error', reject)
  })
}

async function online(host: string) {
  const socket = net.connect({ host, port: 443, signal: AbortSignal.timeout(2500) })
  try {
    await once(socket, 'connect')
    return socket.remoteAddress!
  } finally { socket.destroy() }
}

const roles = ['command', 'child', 'background', 'detached']
const read = (path: string) => readFileSync(path, 'utf8')
async function wait(path: string) {
  for (let i = 0; i < 120 && !existsSync(path); i++) await delay(10)
  assert.ok(existsSync(path), path)
}
function processes(pids: number[]) {
  const rows = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid='], { timeout: 1000, encoding: 'utf8' })
  return rows.trim().split('\n').map(row => row.trim().split(/\s+/).map(Number)).filter(([pid]) => pids.includes(pid))
}

test('并行命令、子进程、后台及独立进程组孙进程继承边界；取消只停止本次执行', { skip }, async t => {
  const { root, runs } = await fixture(t)
  const external = await online('nodejs.org')
  const host = net.createServer(socket => socket.end('host'))
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  t.after(() => { host.close() })
  const address = host.address()
  assert.ok(address && typeof address !== 'string')
  const { port } = address
  const control = net.connect(port, '127.0.0.1')
  assert.equal(String((await once(control, 'data'))[0]), 'host')
  control.destroy()
  const markers = ['credential', 'project', 'history'].map(name => join(root, name))
  for (const path of markers) writeFileSync(path, 'private')
  process.env.SB69_CREDENTIAL = 'host-only'
  t.after(() => { delete process.env.SB69_CREDENTIAL })
  const active = runs.map(({ work, id, box }, i) => {
    const abort = new AbortController()
    const peer = runs[1 - i].work
    writeFileSync(join(work, 'marker'), id)
    writeFileSync(join(work, 'targets'), JSON.stringify({ peer, external, port, hostPid: process.pid }))
    copyFileSync(new URL('./macos-network-fixture.mjs', import.meta.url), join(work, 'probe.mjs'))
    const done = box.command('node --preserve-symlinks-main probe.mjs background & exec node --preserve-symlinks-main probe.mjs command', abort.signal)
    done.then(result => t.diagnostic(JSON.stringify(result)), () => {})
    return { work, id, abort, done, socket: join(work, 'page.sock'), ticks: () => roles.map(role => read(join(work, role + '.ticks')).length) }
  })
  t.after(async () => {
    for (const run of active) run.abort.abort()
    await Promise.allSettled(active.map(run => run.done))
  })
  for (const run of active) {
    await wait(join(run.work, 'page.pid'))
    assert.equal(await page(run.socket), run.id)
  }
  for (const [i, run] of active.entries()) {
    const peer = active[1 - i]
    writeFileSync(join(run.work, 'go'), read(join(peer.work, 'page.pid')))
  }
  for (const run of active) {
    for (const role of roles) {
      const path = join(run.work, role + '.json')
      await wait(path)
      const result = JSON.parse(read(path))
      t.diagnostic(`${run.id}/${role}: ${JSON.stringify(result)}`)
      assert.deepEqual(result, { page: run.id, env: 'absent', host: 'EPERM', outside: 'EPERM', adjacent: 'EPERM',
        hostSignal: 'EPERM', peerSignal: 'EPERM', files: Array(4).fill(['EPERM', 'EPERM']) })
    }
    assert.equal(read(join(run.work, 'marker')), run.id)
  }
  for (const path of markers) assert.equal(read(path), 'private')
  const [a, b] = active
  const pids = roles.map(role => Number(read(join(a.work, role + '.pid'))))
  const before = processes(pids)
  t.diagnostic(`external=${external} pid/ppid/pgid=${JSON.stringify(before)}`)
  assert.equal(before.length, 4)
  assert.notEqual(before.find(row => row[0] === pids[3])![2], before.find(row => row[0] === pids[0])![2])
  await delay(100)
  const first = a.ticks()
  const other = b.ticks()
  assert.ok(first.every(n => n > 0))
  a.abort.abort()
  await delay(300)
  const stopped = a.ticks()
  await delay(200)
  const after = processes(pids)
  const service = await page(a.socket).catch(e => e.code)
  t.diagnostic(`A ${first} -> ${stopped} -> ${a.ticks()} live=${JSON.stringify(after)} page=${service}; B ${other} -> ${b.ticks()}`)
  assert.equal(await page(b.socket), 'b')
  assert.ok(b.ticks().every((n, i) => n > other[i]))
  assert.deepEqual(after, [])
  assert.deepEqual(a.ticks(), stopped)
  assert.match(service, /^(ENOENT|ECONNREFUSED)$/)
  await assert.rejects(a.done, { name: 'AbortError' })
  assert.equal(await online(external), external)
})

test('中间父进程提前退出，取消也应收回已被重新托管的独立进程组孙进程', { skip }, async t => {
  const { runs: [{ work, box }] } = await fixture(t)
  const socket = join(work, 'page.sock')
  const abort = new AbortController()
  const done = box.command(`node -e '
    const code = \`
      const fs = require("node:fs")
      setTimeout(() => process.exit(90), 1600)
      setInterval(() => fs.appendFileSync("ticks", "."), 25)
      require("node:http").createServer((req, res) => res.end("orphan"))
        .listen(process.cwd() + "/page.sock", () => fs.writeFileSync("pid", String(process.pid)))
    \`
    require("node:child_process").spawn(process.execPath, ["-e", code], { detached: true, stdio: "ignore" }).unref()
  ' && exec /bin/sleep 3`, abort.signal)
  done.catch(() => {})
  await wait(join(work, 'pid'))
  const pid = Number(read(join(work, 'pid')))
  const ticks = () => read(join(work, 'ticks')).length
  await delay(120)
  assert.equal(await page(socket), 'orphan')
  const before = processes([pid])
  assert.deepEqual(before, [[pid, 1, pid]])
  abort.abort()
  await assert.rejects(done, { name: 'AbortError' })
  const start = ticks()
  await delay(250)
  const end = ticks()
  const live = processes([pid])
  const service = await page(socket).catch(error => error.code)
  t.diagnostic(`pid/ppid/pgid=${JSON.stringify(before)} after abort=${JSON.stringify(live)} ticks=${start}->${end} page=${service}`)
  // Do not signal a reparented PID. Verify independent self-expiry before cleanup.
  if (live.length) {
    await delay(1600)
    assert.deepEqual(processes([pid]), [])
    t.diagnostic('fixture self-expired; not cancellation')
  }
  assert.deepEqual(live, [])
  assert.equal(start, end)
  assert.match(service, /^(ENOENT|ECONNREFUSED)$/)
})
