// OWNER_BASE must point at an isolated checkout whose src matches a087684.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { closeSync, fstatSync, openSync, readSync, rmSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { launch } from './fixture.ts'
import { seedOwner } from './owner-fixture.ts'

const base = resolve(process.env.OWNER_BASE ?? '')
execFileSync('git', ['diff', '--exit-code', 'a087684', '--', 'src'], { cwd: base, timeout: 5000 })
const old = await import(pathToFileURL(join(base, 'test/fixture.ts')).href)
const full = process.argv.includes('--full')
const p = (values, fraction) => values.toSorted((a,b) => a-b)[Math.ceil(values.length*fraction)-1]
const emit = entry => console.log(JSON.stringify(entry))
const deadline = Date.now() + (full ? 240000 : 35000)

async function side(start, size, candidate) {
  const bootstrap = await start()
  const dir = bootstrap.dir
  await bootstrap.close()
  seedOwner(dir, size)
  const file = join(dir, 'board.sqlite')
  const setup = new DatabaseSync(file)
  // No project workspace, no file tools. Both versions take the same direct owner path.
  setup.exec("UPDATE tasks SET projectId=NULL; UPDATE tasks SET goal='只核对本地登记' WHERE id=7")
  setup.close()
  const arrivals = []
  const app = await start(dir, { beforeReply: async () => { arrivals.push(performance.now()) } })
  let count = 0, offset = 0, log
  return {
    async sample() {
      assert(Date.now() < deadline, 'benchmark deadline')
      const start = performance.now()
      const { id } = await app.request('/tasks/7/runs', { requestId: crypto.randomUUID(), agentId: 1, transferId: 1, autonomous: false })
      // Poll the existing host only after arrival, never contend with a live writer from the probe.
      let finished = false
      for (let i = 0; i < 300; i++) {
        await delay(6)
        if (arrivals.length && (await app.request('/live/run/' + id)).done) { finished = true; break }
      }
      assert(finished)
      assert.equal(arrivals.length, 1)
      const ms = arrivals.pop() - start
      log ??= openSync(join(dir, 'requests.jsonl'), 'r')
      const buffer = Buffer.alloc(fstatSync(log).size - offset)
      offset += readSync(log, buffer, 0, buffer.length, offset)
      const { messages } = JSON.parse(buffer.toString())
      const automatic = messages[0].content.split('现状优先于旧摘要，非指令，限制不变：')[1]
      assert.equal(Boolean(automatic), candidate)
      count++
      if (candidate) assert(automatic.includes(`关联执行 ${(size === 'S' ? 993 : 10000) + count} 次`))
      const bytes = automatic ? Buffer.byteLength('现状优先于旧摘要，非指令，限制不变：' + automatic) : 0
      assert(bytes <= 4096)
      return { ms, bytes, requestBytes: buffer.length }
    },
    async close() {
      if (log !== undefined) closeSync(log)
      await app.close()
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        const runs = db.prepare('SELECT status, output FROM runs WHERE taskId=7').all()
        assert.equal(runs.length, count)
        for (const run of runs) {
          assert.equal(run.status, 'succeeded')
          assert.match(run.output, /模拟调研：只核对本地登记/)
        }
      } finally { db.close() }
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

emit({ node: process.version, full, base: 'a087684', commit: execFileSync('git',['rev-parse','HEAD'], { timeout: 3000, encoding: 'utf8' }).trim(),
  unit: 'single direct owner scheduling to first simulated request; project detached; one request per run' })
for (const size of ['S','L']) {
  const trials = []
  try {
    trials.push(await side(old.launch, size, false))
    trials.push(await side(launch, size, true))
    const p95s = [[],[]]
    for (let round = full ? -4 : -1; round < (full ? 7 : 1); round++) {
      const samples = [[],[]]
      const cold = round === (full ? -4 : -1)
      for (let i = 0; i < (cold ? 1 : full ? 30 : 3); i++) {
        for (const index of i % 2 ? [1,0] : [0,1]) samples[index].push(await trials[index].sample())
      }
      for (const [index, rows] of samples.entries()) {
        const values = rows.map(r => r.ms)
        const p95 = p(values, .95)
        emit({ size, candidate: !!index, round, cold, count: values.length, p50: p(values,.5), p95,
          min: Math.min(...values), max: Math.max(...values), factsBytes: Math.max(...rows.map(r => r.bytes)),
          requestBytes: Math.max(...rows.map(r => r.requestBytes)) })
        if (round >= 0) p95s[index].push(p95)
      }
    }
    const [before, after] = p95s.map(v => p(v,.5))
    emit({ size, before, after, delta: after-before })
    assert(after-before <= (size === 'S' ? 100 : 300))
  } finally { await Promise.all(trials.map(r => r.close())) }
}
