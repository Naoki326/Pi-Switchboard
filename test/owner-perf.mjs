// node test/owner-perf.mjs --size empty --case task_get,list,write,mail,chat --concurrency 1,4
// node test/owner-perf.mjs --full --size S,empty --timeout 1800000 > owner-t0.jsonl
// L is opt-in. Select its cases explicitly: the original list includes 110,000 runs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, rmSync } from 'node:fs'
import { cpus, loadavg } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'

const emit = row => console.log(JSON.stringify(row))
const hash = data => createHash('sha256').update(data).digest('hex')
const bytes = data => Buffer.byteLength(JSON.stringify(data))
const now = () => performance.now()

// Loaded only in launch's isolated server. Time the original synchronous command,
// not two simulated completions. Collect plans separately from measured rounds.
async function instrument() {
  assert.equal(process.env.SWITCHBOARD_LAB, '1')
  console.log = console.error // reserve stdout for JSONL
  if (new URL(import.meta.url).search === '?init') return
  let warnings = 0
  const warn = console.warn
  console.warn = (...args) => {
    if (/执行过程快照暂未保存|未能保存本次用量统计/.test(args[0])) warnings++
    warn(...args)
  }
  const { commands } = await import('../src/management.ts')
  const get = commands.find(c => c.name === 'task_get')
  const run = get.run
  const read = StatementSync.prototype.get
  let sql = 0, gets = [], queries, letter
  for (const method of ['all', 'get', 'run', 'iterate']) {
    const execute = StatementSync.prototype[method]
    StatementSync.prototype[method] = function (...args) {
      sql++
      if (queries) queries.add(this.sourceSQL)
      return execute.apply(this, args)
    }
  }
  get.run = function (ctx, args) {
    const before = sql, start = now()
    const result = run(ctx, args)
    gets.push({ ms: now() - start, sql: sql - before, bytes: bytes(result), taskId: args.taskId })
    return result
  }
  process.on('message', message => {
    if (!message.ownerPerf) return
    // Poll between server turns. A cross-process reader can block a live checkpoint.
    if (message.ids) {
      if (!letter) {
        const db = new DatabaseSync(join(process.env.SWITCHBOARD_DIR, 'board.sqlite'), { readOnly: true })
        letter = db.prepare('SELECT status,answer,error FROM mail WHERE id=?')
      }
      process.send(message.ids.map(id => read.call(letter, id)))
      return
    }
    process.send({ warnings, sql, gets, queries: queries && [...queries], peakRssBytes: process.resourceUsage().maxRSS * 1024 })
    sql = 0
    gets = []
    queries = message.ownerPerf === 'profile' ? new Set() : undefined
  })
}

function stats(values) {
  const a = values.toSorted((x, y) => x - y)
  return { min: a[0], p50: a[Math.ceil(a.length / 2) - 1], p95: a[Math.ceil(a.length * .95) - 1], max: a.at(-1) }
}

function options() {
  const { values } = parseArgs({ options: {
    full: { type: 'boolean' }, size: { type: 'string' }, case: { type: 'string' },
    concurrency: { type: 'string' }, timeout: { type: 'string' }, count: { type: 'string' },
  } })
  const full = !!values.full
  function select(value, allowed) {
    const selected = value?.split(',') ?? allowed
    assert(selected.every(v => allowed.includes(v)) && new Set(selected).size === selected.length, `Expected ${allowed}`)
    return selected
  }
  const timeout = Number(values.timeout ?? (full ? 1800000 : 60000))
  const count = Number(values.count ?? (full ? 32 : 4))
  assert(Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 2147483647)
  assert(Number.isSafeInteger(count) && count >= (full ? 30 : 1))
  const sizes = select(values.size ?? (full ? 'S,empty' : 'empty'), ['empty', 'S', 'L'])
  assert(!sizes.includes('L') || values.case, 'Choose --case explicitly for L')
  return { sizes, full, timeout, count, warmup: full ? 3 : 0, rounds: full ? 7 : 1,
    cases: select(values.case, ['task_get', 'list', 'write', 'mail', 'chat']),
    concurrency: select(values.concurrency, ['1', '4']).map(Number) }
}

async function main() {
  const config = options()
  const { launch, temporaryRoot } = await import('./fixture.ts')
  const base = process.env.OWNER_COMPARE
  const ref = process.env.OWNER_COMPARE_REF || 'a087684'
  if (base) {
    assert(config.full && /^[0-9a-f]{7,40}$/.test(ref))
    execFileSync('git', ['diff', '--exit-code', ref, '--', 'src', 'package-lock.json'], { cwd: base, timeout: 5000 })
  }
  const old = base ? await import(pathToFileURL(join(base, 'test/fixture.ts')).href) : undefined
  const fixture = new URL('./owner-fixture.ts', import.meta.url)
  const { seedOwner } = await import(fixture)
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', timeout: 3000 }).trim()
  emit({ type: 'config', comparison: old ? ref + ' vs candidate' : 'A/A', ...config, at: new Date(), command: process.argv.slice(1), node: process.version,
    sqlite: process.versions.sqlite, cpu: cpus()[0].model, load: loadavg(), commit: git('rev-parse', 'HEAD'),
    sourceDiff: hash(git('diff', 'HEAD', '--', 'src')), lock: hash(readFileSync('package-lock.json')),
    fixture: hash(readFileSync(fixture)), probe: hash(readFileSync(import.meta.filename)),
    replay: process.env.OWNER_REPLAY === undefined ? 'synthetic' : 'verified fixture.json',
    provider: hash(readFileSync(new URL('./provider.ts', import.meta.url))),
    sqlScope: 'Server StatementSync executions per round including background activity; task_get also counted separately',
    timing: { mail: 'batch start to provider beforeReply', chat: 'batch start to provider beforeReply',
      task_get: 'command.run only', list: 'HTTP to last byte', write: 'HTTP to last byte' },
    rss: 'server process high-water mark since launch, fresh per size/case/concurrency/side' })
  const servers = new Set()
  let active = {}
  const timer = setTimeout(() => {
    emit({ type: 'timeout', ...active, errors: 1 })
    for (const server of servers) server.kill('SIGKILL')
    process.exit(124)
  }, config.timeout)
  async function* trial(size, name, concurrency, side) {
    const startHost = side === 'base' ? old.launch : launch
    const key = { size, name, concurrency, side }
    active = key
    const dir = temporaryRoot('owner-perf-')
    assert(!existsSync(dir + '-samples'))
    const arrivals = []
    let server, app, db, log
    const spawned = channel('tracing:child_process.spawn:end')
    const capture = ({ process: child }) => {
      if (child.spawnargs.includes(preload.href) || child.spawnargs.includes(init.href)) {
        server = child
        servers.add(child)
      }
    }
    const init = new URL('?init', import.meta.url)
    const preload = new URL('?server', import.meta.url)
    async function snapshot(ownerPerf = 'reset', ids) {
      const reply = once(server, 'message')
      server.send({ ownerPerf, ids })
      const [result] = await reply
      if (!ids) assert.equal(result.warnings, 0, 'Snapshot or usage checkpoint failed')
      return result
    }
    try {
      spawned.subscribe(capture)
      const bootstrap = await startHost(dir, { preload: init })
      await bootstrap.close()
      servers.delete(server)
      const { agentId, taskId } = seedOwner(dir, size)
      assert.equal(taskId, 7)
      assert.equal(agentId, 1)
      db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true, timeout: 3000 })
      assert.equal(db.prepare('SELECT provider FROM active_agents WHERE id=?').get(agentId).provider, 'lab')
      const goal = db.prepare('SELECT goal FROM tasks WHERE id=?').get(taskId).goal
      const tables = ['tasks', 'runs', 'internal_runs', 'internal_history', 'board', 'mail', 'team_changes',
        'child_reviews', 'acceptances', 'releases', 'event_receipts']
      const counts = () => Object.fromEntries(tables.map(table =>
        [table, db.prepare(`SELECT count(*) n FROM ${table}`).get().n]))
      const expected = counts()
      assert.equal(expected.runs, { empty: 0, S: 993, L: 110000 }[size])
      const digest = createHash('sha256')
      for (const table of tables) {
        digest.update(table)
        for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).iterate()) digest.update(JSON.stringify(row))
      }
      const dataHash = digest.digest('hex')
      emit({ type: 'seed', ...key, taskId, agentId, counts: expected, dataHash })
      app = await startHost(dir, { preload, beforeReply: async () => { arrivals.push(now()) } })
      spawned.unsubscribe(capture)
      assert(server?.connected && /^http:\/\/127\.0\.0\.1:\d+$/.test(app.url))
      const { request } = app
      yield dataHash
      log = openSync(join(dir, 'requests.jsonl'), 'r')
      let offset = 0, serial = 0
      async function batch(n) {
        const ids = Array.from({ length: n }, () => `owner-perf-${++serial}`)
        if (name === 'list' || name === 'write') {
          const write = name === 'write'
          if (write) expected.board += n
          const responses = await Promise.all(ids.map(async requestId => {
            const start = now()
            const response = await fetch(app.url + '/api/tasks' + (write ? `/${taskId}/board` : ''), write ? {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ kind: 'note', text: '核对记录', requestId }),
            } : { headers: { Connection: 'close' }, signal: AbortSignal.timeout(45000) })
            const data = await response.bytes()
            const ms = now() - start
            assert.equal(response.status, write ? 201 : 200)
            return { ms, data }
          }))
          return responses.map(({ ms, data }) => {
            const result = JSON.parse(Buffer.from(data.buffer, data.byteOffset, data.length).toString())
            if (write) assert(result.id > 0)
            else {
              assert.equal(result.length, expected.tasks)
              assert(result.some(row => row.id === taskId && row.goal === goal))
              assert.equal(result.reduce((sum, row) => sum + row.runs.length, 0), expected.runs - expected.internal_runs)
            }
            return { ms, bytes: data.length }
          })
        }
        const tool = name === 'task_get'
        const question = tool ? `工作 #${taskId} 核对现行工作 task_get ${taskId}` : name === 'mail' ? '整体进展如何' : '早上好'
        const context = name === 'mail' ? { taskId } : undefined
        expected.mail += n
        const start = now()
        const mailIds = await Promise.all(ids.map(async requestId => {
          const mail = await request('/mail', { requestId, agentId, question, context })
          assert.deepEqual(mail.context, context)
          await request(`/mail/${mail.id}/wake`, {})
          return mail.id
        }))
        let rows
        do {
          await delay(5)
          rows = await snapshot('mail', mailIds)
        } while (rows.some(row => ['running', 'queued'].includes(row.status)))
        for (const row of rows) {
          assert.equal(row.status, 'succeeded', row.error ?? question)
          if (tool) {
            const result = JSON.parse(row.answer)
            const detail = JSON.parse(result.content[0].text)
            assert.equal(detail.goal, goal)
            assert.deepEqual(detail.runs, [])
          }
        }
        const buf = Buffer.alloc(fstatSync(log).size - offset)
        offset += readSync(log, buf, 0, buf.length, offset)
        const lines = buf.toString().trim().split('\n')
        assert.equal(lines.length, n * (tool ? 2 : 1))
        assert.equal(arrivals.length, lines.length)
        const times = arrivals.splice(0)
        if (tool) return []
        return lines.map((line, i) => {
          const { messages } = JSON.parse(line)
          assert.equal(messages.at(-1).role, 'user')
          assert(JSON.stringify(messages.at(-1)).includes(question))
          assert.equal(JSON.stringify(messages).includes(goal), !!context)
          const segment = messages[0].content.split('本轮工作事实：')[1]
          const factsBytes = segment ? Buffer.byteLength(segment) : 0
          if (existsSync(side === 'base' ? join(base, 'src/owner-mail.ts') : new URL('../src/owner-mail.ts', import.meta.url))) {
            assert.equal(!!segment, !!context)
            if (context) assert(segment.includes('关联执行 ' + ({ empty: 0, S: 993, L: 10000 })[size] + ' 次'))
          }
          assert(factsBytes <= 4096)
          return { ms: times[i] - start, bytes: Buffer.byteLength(line), factsBytes }
        })
      }
      const p95s = []
      for (const [phase, rounds] of [['first', 1], ['warmup', config.warmup], ['hot', config.rounds], ['profile', 1]]) {
        for (let round = 1; round <= rounds; round++) {
          active = { ...key, phase, round }
          const count = phase === 'first' || phase === 'profile' ? concurrency : config.count
          await snapshot(phase)
          const samples = []
          for (let i = 0; i < count; i += concurrency) samples.push(...await batch(Math.min(concurrency, count - i)))
          const { sql, gets, queries, peakRssBytes } = await snapshot()
          assert(sql > 0, 'No measured server activity')
          assert.deepEqual(counts(), expected)
          assert.equal(gets.length, name === 'task_get' ? count : 0)
          assert(gets.every(get => get.taskId === taskId))
          samples.push(...gets)
          assert.equal(samples.length, count)
          if (queries) {
            const plans = queries.filter(q => /^\s*(SELECT|WITH)/i.test(q)).map(q => ({
              id: hash(q), plan: db.prepare('EXPLAIN QUERY PLAN ' + q).all().map(r => r.detail),
            }))
            emit({ type: 'plans', ...active, sql, plans })
            continue
          }
          const ms = stats(samples.map(s => s.ms))
          emit({ type: 'round', ...active, ms, samples, sql, peakRssBytes, errors: 0 })
          if (phase === 'hot') p95s.push(ms.p95)
          yield phase
        }
      }
      const { min, p50: median, max } = stats(p95s)
      const stable = config.full ? max - min <= Math.max(10, median * .2) : null
      emit({ type: 'summary', ...key, p95s, min, median, max, stable })
      assert.notEqual(stable, false, 'Unstable service timing')
    } catch (error) {
      emit({ type: 'failure', ...active, errors: 1, reason: error.message.slice(0, 250) })
      throw error
    } finally {
      spawned.unsubscribe(capture)
      if (log !== undefined) closeSync(log)
      db?.close()
      await app?.close()
      servers.delete(server)
      rmSync(dir, { recursive: true, force: true })
      rmSync(dir + '-samples', { recursive: true, force: true })
    }
  }
  try {
    for (const size of config.sizes) for (const name of config.cases) for (const concurrency of config.concurrency) {
      const a = trial(size, name, concurrency, old ? 'base' : 'A')
      const b = config.full && trial(size, name, concurrency, old ? 'candidate' : 'A2')
      try {
        for await (const step of a) {
          if (b) assert.equal((await b.next()).value, step, 'A/A data or phase mismatch')
        }
        if (b) assert((await b.next()).done)
      } finally {
        if (b) await b.return()
      }
    }
  } finally {
    clearTimeout(timer)
  }
}

if (['?server', '?init'].includes(new URL(import.meta.url).search)) await instrument()
else await main()
