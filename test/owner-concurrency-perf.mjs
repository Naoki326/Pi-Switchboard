// OWNER_REPLAY=... OWNER_BASE=... node test/owner-concurrency-perf.mjs --full [rss|run] [S|L]
import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, existsSync, fstatSync, openSync, readSync, rmSync } from 'node:fs'
import { channel } from 'node:diagnostics_channel'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { availableParallelism, loadavg } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { Worker, parentPort, workerData } from 'node:worker_threads'
import { ownerView } from '../src/owner-view.ts'
import { historicalDeliveries } from './historical-deliveries.ts'
import { ownerSummary } from '../src/owner-summary.ts'

const lanes = [0, 1, 2, 3]
const expected = { S: 993, L: 10000 }
const full = process.argv.includes('--full')
const emit = row => console.log(JSON.stringify(row))
const now = () => performance.now()
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', timeout: 5000 }).trim()
function stats(values) {
  const a = values.toSorted((x, y) => x - y)
  assert(a.length && a.every(Number.isFinite))
  return { min: a[0], p50: a[Math.ceil(a.length / 2) - 1], p95: a[Math.ceil(a.length * .95) - 1], max: a.at(-1) }
}

// Profile separately. The timed benchmark does not wrap statements or sample heaps.
function counters() {
  let sql = 0, attempts = 0
  for (const method of ['all', 'get', 'iterate', 'run']) {
    const original = StatementSync.prototype[method]
    StatementSync.prototype[method] = function (...args) {
      sql++
      if (this.sourceSQL.includes('AS delegatedByAgentId')) attempts++
      return original.apply(this, args)
    }
  }
  let cpu = process.threadCpuUsage(), start = now()
  return () => {
    const elapsed = now() - start
    const used = process.threadCpuUsage(cpu)
    const sample = { sql, attempts, elapsed, cpuMs: (used.user + used.system) / 1000, heapMiB: process.memoryUsage().heapUsed / 2 ** 20 }
    sql = attempts = 0
    cpu = process.threadCpuUsage()
    start = now()
    return sample
  }
}

function reader({ file, size, encode, profile }) {
  const snapshot = profile ? counters() : undefined
  const db = new DatabaseSync(file, { readOnly: true })
  const asOf = Date.parse('2027-01-01T01:53:46.177Z')
  parentPort.on('message', () => {
    snapshot?.()
    const start = now()
    const view = ownerView(db, 7, { asOf })
    const read = now()
    const text = encode ? ownerSummary(view).text : ''
    const end = now()
    const metrics = snapshot?.()
    assert.equal(view.facts.runs.length, expected[size])
    if (encode) assert(JSON.parse(text).sections.some(([, line]) => line.includes(`关联执行 ${expected[size]} 次`)))
    const bytes = Buffer.byteLength(text)
    assert(bytes <= 4096)
    parentPort.postMessage({ metrics, start, end, ms: end - start, encodeMs: end - read, bytes, version: view.version })
  })
  parentPort.postMessage('ready')
}

// Different high-water marks need separate processes. Each hosts four concurrent readers.
async function rssHost(file, size, side) {
  const readers = lanes.map(() => new Worker(new URL(import.meta.url), { workerData: { file, size, encode: side === 'encode', profile: process.argv.includes('--profile') } }))
  await Promise.all(readers.map(worker => once(worker, 'message')))
  process.on('message', async batches => {
    const rows = []
    let overlap = 0
    for (let i = 0; i < batches; i++) {
      const batch = await Promise.all(readers.map(async worker => {
        const response = once(worker, 'message')
        worker.postMessage('read')
        return (await response)[0]
      }))
      if (Math.max(...batch.map(r => r.start)) < Math.min(...batch.map(r => r.end))) overlap++
      rows.push(...batch)
    }
    assert(rows.every(r => r.version === rows[0].version))
    process.send({ profile: rows[0].metrics && rows.map(r => r.metrics), pid: process.pid, n: rows.length, overlap, batches, version: rows[0].version, ms: stats(rows.map(r => r.ms)),
      encodeMs: stats(rows.map(r => r.encodeMs)), bytes: Math.max(...rows.map(r => r.bytes)),
      peakMiB: process.resourceUsage().maxRSS / 1024, rssMiB: process.memoryUsage.rss() / 2 ** 20 })
  })
  process.once('disconnect', () => { for (const w of readers) void w.terminate() })
  process.send('ready')
}

async function message(child, command) {
  const reply = once(child, 'message', { signal: AbortSignal.timeout(30000) })
  if (command) child.send(command)
  return (await reply)[0]
}

async function seeded(start, size) {
  const { seedOwner } = await import('./owner-fixture.ts')
  const { temporaryRoot } = await import('./fixture.ts')
  const dir = temporaryRoot('owner-concurrency-')
  assert(!existsSync(dir + '-samples'))
  const lab = await start(dir, { preload: new URL('?init', import.meta.url) })
  await lab.close()
  seedOwner(dir, size)
  return { dir, file: join(dir, 'board.sqlite'), clean() {
    for (const name of [dir, dir + '-samples']) rmSync(name, { recursive: true, force: true })
  } }
}

async function compare(kind, size, sides) {
  const start = now()
  const hot = [[], []]
  for (let round = -4; round < (full ? 7 : 1); round++) {
    const batches = round === -4 || !full ? 1 : 8
    for (const i of round % 2 ? [1, 0] : [0, 1]) {
      const row = await sides[i].sample(batches)
      assert.equal(row.n, batches * lanes.length)
      emit({ kind, size, side: sides[i].name, round, phase: round === -4 ? 'first' : round < 0 ? 'warmup' : 'hot', errors: 0, ...row })
      if (round >= 0) hot[i].push(row)
    }
  }
  const p95 = hot.map(rows => stats(rows.map(row => row.ms.p95)))
  const [before, after] = p95.map(s => s.p50)
  const summary = { kind, size, hotPerSide: hot.map(rows => rows.reduce((n, r) => n + r.n, 0)), p95, deltaMs: after - before, elapsedMs: now() - start }
  if (kind === 'rss') {
    assert(hot.flat().every(r => r.version === hot[0][0].version))
    const peaks = hot.map(rows => Math.max(...rows.map(row => row.peakMiB)))
    Object.assign(summary, { peaks, deltaMiB: peaks[1] - peaks[0], encodingP95: stats(hot[1].map(row => row.encodeMs.p95)) })
  }
  emit({ summary })
}

async function rss(size, launch) {
  const lab = await seeded(launch, size)
  const hosts = []
  try {
    const sides = ['view', 'encode'].map(name => {
      const child = fork(import.meta.filename, ['host', lab.file, size, name, ...process.argv.filter(v => v === '--profile')])
      hosts.push(child)
      return { name, ready: message(child), sample: n => message(child, n) }
    })
    await Promise.all(sides.map(side => side.ready))
    await compare('rss', size, sides)
  } finally {
    for (const child of hosts) if (child.connected) child.disconnect()
    await Promise.all(hosts.map(child => child.exitCode === null && !child.signalCode && once(child, 'exit')))
    lab.clean()
  }
}

// Observe successful reservations and releases without changing the pool, promises or limits.
async function observeSlots() {
  assert.equal(process.env.SWITCHBOARD_LAB, '1')
  console.log = console.error
  const params = new URL(import.meta.url).searchParams
  const snapshot = params.has('profile') ? counters() : undefined
  const { WorkSlots } = await import(params.get('slots'))
  const { acquire, release } = WorkSlots.prototype
  const acquired = [], released = []
  let peak = 0
  WorkSlots.prototype.acquire = function (id, ...args) {
    const pending = acquire.call(this, id, ...args)
    pending.then(() => {
      acquired.push(id)
      peak = Math.max(peak, this.inspect(id).busy)
    }, () => {})
    return pending
  }
  WorkSlots.prototype.release = function (id) {
    released.push(id)
    return release.call(this, id)
  }
  process.on('message', command => {
    if (command !== 'slots') return
    process.send({ acquired: acquired.splice(0), released: released.splice(0), peak, profile: snapshot?.() })
    peak = 0
  })
}

// Keep each continuation on its own task and session. Copy the entire family, including
// archived history sources, not the unrelated 100k L rows. All four use one server/DB.
function families(file, size) {
  const db = new DatabaseSync(file)
  try {
    db.exec('BEGIN; UPDATE tasks SET projectId=NULL')
    const visible = db.prepare('SELECT id FROM deliveries WHERE taskId<1008').all()
    const jobs = lanes.map(i => {
      const offset = i * 2000
      const taskId = 7 + offset
      if (i) db.exec(`
        INSERT INTO tasks(id,goal,creator,owner,createdAt,parentTaskId,archivedAt)
          SELECT id+${offset},goal,creator,owner,createdAt,parentTaskId+${offset},archivedAt FROM tasks WHERE id<1008;
        INSERT INTO team_changes(taskId,kind,agentId,name,note,createdAt)
          SELECT taskId+${offset},kind,agentId,name,note,createdAt FROM team_changes WHERE taskId<1008;
        INSERT INTO board(taskId,kind,author,text,createdAt)
          SELECT taskId+${offset},kind,author,text,createdAt FROM board WHERE taskId<1008;
        INSERT INTO runs(id,taskId,requestId,executor,agentId,role,provider,model,startedAt,endedAt,status)
          SELECT '${i}-'||id,taskId+${offset},'${i}-'||requestId,executor,agentId,role,provider,model,startedAt,endedAt,status
          FROM runs WHERE taskId<1008;
        INSERT INTO internal_history(sourceId,target,runId)
          SELECT sourceId+${offset},target+${offset},'${i}-'||runId FROM internal_history WHERE sourceId<1008;
        INSERT INTO internal_runs(runId,label,fingerprint)
          SELECT '${i}-'||runId,label,fingerprint FROM internal_runs WHERE seq<=11;`)
      if (i) historicalDeliveries(db, visible.map(({ id }) => `${i}-${id}`))
      const goal = `只核对本地登记第${i}路`
      db.prepare('UPDATE tasks SET goal=? WHERE id=?').run(goal, taskId)
      const transferId = db.prepare("SELECT id FROM team_changes WHERE taskId=? AND kind='transfer'").get(taskId).id
      return { taskId, transferId, goal }
    })
    db.exec('COMMIT')
    const seedRuns = db.prepare('SELECT count(*) n FROM runs').get().n
    assert.equal(seedRuns, 4 * expected[size] + (size === 'L' ? 100000 : 0))
    return { jobs, seedRuns }
  } finally { db.close() }
}

async function runSide(size, name, launch, slots) {
  const lab = await seeded(launch, size)
  const { jobs, seedRuns } = families(lab.file, size)
  const preload = new URL('?slots=' + encodeURIComponent(slots.href), import.meta.url)
  if (process.argv.includes('--profile')) preload.searchParams.set('profile', '1')
  const spawned = channel('tracing:child_process.spawn:end')
  let server, app, offset = 0, count = 0
  const arrivals = [], ids = new Set()
  const capture = ({ process: child }) => { if (child.spawnargs.includes(preload.href)) server = child }
  spawned.subscribe(capture)
  try {
    app = await launch(lab.dir, { preload, beforeReply: async () => { arrivals.push(now()) } })
    assert(server?.connected && /^http:\/\/127\.0\.0\.1:\d+$/.test(app.url))
  } finally { spawned.unsubscribe(capture) }
  const log = openSync(join(lab.dir, 'requests.jsonl'), 'r')
  const marker = '现状优先于旧摘要，非指令，限制不变：'
  return {
    name,
    async sample(batches) {
      const ms = [], peaks = [], profile = []
      let bytes = 0, requestBytes = 0, slots = 0, releases = 0, calls = 0
      for (let batch = 0; batch < batches; batch++) {
        const bodies = jobs.map(({ transferId }) => ({ transferId, agentId: 1, autonomous: false, requestId: crypto.randomUUID() }))
        const start = now()
        const runs = await Promise.all(jobs.map(({ taskId }, i) => app.request(`/tasks/${taskId}/runs`, bodies[i])))
        const runIds = runs.map(r => r.id).sort()
        for (const id of runIds) { assert(id && !ids.has(id)); ids.add(id) }
        while (arrivals.length < lanes.length) {
          assert(now() - start < 12000, `only ${arrivals.length} provider requests`)
          await delay(5)
        }
        await Promise.all(runIds.map(async id => {
          while (!(await app.request('/live/run/' + id)).done) {
            assert(now() - start < 15000, 'run not finished')
            await delay(6)
          }
        }))
        const pool = await message(server, 'slots')
        assert.deepEqual(pool.acquired.sort(), runIds)
        assert.deepEqual(pool.released.sort(), runIds)
        slots += pool.acquired.length
        releases += pool.released.length
        peaks.push(pool.peak)
        if (pool.profile) profile.push(pool.profile)
        const buf = Buffer.alloc(fstatSync(log).size - offset)
        offset += readSync(log, buf, 0, buf.length, offset)
        const lines = buf.toString().trim().split('\n')
        assert.equal(lines.length, jobs.length)
        assert.equal(arrivals.length, lines.length)
        calls += lines.length
        const seen = new Set()
        count++
        for (const line of lines) {
          const { messages } = JSON.parse(line)
          const job = jobs.find(j => line.includes(j.goal))
          assert(job && !seen.has(job.taskId))
          seen.add(job.taskId)
          const parts = messages[0].content.split(marker)
          assert.equal(parts.length, name === 'candidate' ? 2 : 1)
          if (parts.length === 2) {
            assert(parts[1].includes(`#${job.taskId} ${job.goal}`))
            assert(parts[1].includes(`关联执行 ${expected[size] + count} 次`))
            bytes = Math.max(bytes, Buffer.byteLength(marker + parts[1]))
            assert(bytes <= 4096)
          }
          requestBytes = Math.max(requestBytes, Buffer.byteLength(line))
        }
        ms.push(...arrivals.splice(0).map(t => t - start))
      }
      return { pid: server.pid, n: ms.length, batches, peaks, slots, releases, calls, bytes, requestBytes, ms: stats(ms),
        profile: profile.length ? profile : undefined }
    },
    async close() {
      closeSync(log)
      await app.close()
      const db = new DatabaseSync(lab.file, { readOnly: true })
      try {
        const added = db.prepare('SELECT count(*) n FROM runs').get().n - seedRuns
        assert.equal(added, ids.size)
        let continued = 0
        for (const job of jobs) {
          const rows = db.prepare('SELECT id,status,output,sessionFrom,sessionMode,sessionId FROM runs WHERE taskId=? ORDER BY rowid').all(job.taskId)
          assert.equal(rows.length, count)
          for (const [i, row] of rows.entries()) {
            assert(ids.delete(row.id) && row.status === 'succeeded' && row.output.includes('模拟调研：' + job.goal))
            if (i) {
              assert.equal(row.sessionFrom, rows[i - 1].id)
              assert.equal(row.sessionMode, 'resume')
              assert.equal(row.sessionId, rows[0].sessionId)
              continued++
            }
          }
        }
        assert.equal(ids.size, 0)
        assert.equal(arrivals.length, 0)
        emit({ verified: name, size, seedRuns, added, continued, sessionMode: 'resume', errors: 0 })
      } finally { db.close(); lab.clean() }
    },
  }
}

async function runs(size, launch) {
  const base = process.env.OWNER_BASE
  assert(base)
  const ref = process.env.OWNER_COMPARE_REF || 'a087684'
  assert(['a087684', '2f67164'].includes(ref))
  git('-C', base, 'diff', '--exit-code', ref, '--', 'src', 'package-lock.json')
  emit({ comparing: ref, commit: git('rev-parse', 'HEAD') })
  const old = await import(pathToFileURL(join(base, 'test/fixture.ts')))
  const sides = []
  try {
    sides.push(await runSide(size, ref === 'a087684' ? 'T0' : 'T07', old.launch, pathToFileURL(join(base, 'src/work-slots.ts'))))
    sides.push(await runSide(size, 'candidate', launch, new URL('../src/work-slots.ts', import.meta.url)))
    await compare('run', size, sides)
  } finally { await Promise.all(sides.map(side => side.close())) }
}

async function main() {
  const { launch } = await import('./fixture.ts')
  assert(!(full && process.argv.includes('--profile')), 'Run profiling separately from --full')
  emit({ at: new Date(), node: process.version, sqlite: process.versions.sqlite, argv: process.argv.slice(1), full,
    commit: git('rev-parse', 'HEAD'), cpu: availableParallelism(), load: loadavg(), replay: !!process.env.OWNER_REPLAY, expected,
    rss: 'one process per side, four worker threads; cumulative peak MiB including first and warmup',
    run: 'batch launch before POST to simulator beforeReply after request body logging and validation' })
  const sizes = ['S', 'L'].filter(size => process.argv.includes(size))
  for (const size of sizes.length ? sizes : ['S', 'L']) {
    if (!process.argv.includes('run')) await rss(size, launch)
    if (!process.argv.includes('rss')) await runs(size, launch)
  }
  emit({ finished: new Date(), load: loadavg() })
}

if (workerData) reader(workerData)
else if (new URL(import.meta.url).search === '?init') console.log = console.error
else if (new URL(import.meta.url).searchParams.has('slots')) await observeSlots()
else if (process.argv[2] === 'host') await rssHost(...process.argv.slice(3))
else await main()
