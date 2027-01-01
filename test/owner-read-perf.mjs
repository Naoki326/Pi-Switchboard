import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { launch } from './fixture.ts'
import { seedOwner } from './owner-fixture.ts'

const full = process.argv.includes('--full')
const n = full ? 30 : 4
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 3000 }).trim()
const names = ['scope', 'facts', 'outcomes', 'view', 'summary']
const modules = {}
const through = process.argv.find(v => names.includes(v)) ?? names.at(-1)
for (const name of names.slice(0, names.indexOf(through) + 1)) {
  const file = new URL('../src/owner-' + name + '.ts', import.meta.url)
  if (existsSync(file)) modules[name] = await import(file)
}
const log = value => console.log(JSON.stringify(value))
log({ commit, node: process.version, sqlite: process.versions.sqlite, full, n, argv: process.argv.slice(2), modules: Object.keys(modules) })
const quantile = (values, p) => values.toSorted((a,b) => a-b)[Math.ceil(values.length * p) - 1]
const tasks = process.argv.filter(v => ['S', 'empty', 'L'].includes(v))
for (const size of tasks.length ? tasks : ['S','L']) {
  const lab = await launch()
  await lab.close()
  const { taskId, agentId } = seedOwner(lab.dir, size)
  const db = new DatabaseSync(join(lab.dir, 'board.sqlite'), { readOnly: true })
  try {
    const asOf = Date.parse('2027-01-01T01:53:46.177Z')
    const expected = { empty: 0, S: 993, L: 10000 }[size]
    const branch = Array.from({ length: 200 }, (_, i) => ({ id: 200-i, agentId, question: '说详细点', fromId: null, taskId: null, runId: null, createdAt: new Date(asOf).toISOString() }))
    branch.at(-1).context = { taskId }
    const request = { id: 201, agentId, question: '整体进展如何', fromId: null, taskId: null, runId: null }
    const runs = {}
    if (modules.scope) runs.scope = [() => modules.scope.ownerScope(db, request, branch), v => assert.equal(v.taskId, taskId)]
    if (modules.facts) runs.facts = [() => modules.facts.ownerFacts(db, taskId, asOf), v => assert.equal(v.runs.length, expected)]
    if (modules.outcomes) {
      const facts = runs.facts[0]()
      runs.outcomes = [() => modules.outcomes.ownerOutcomes(db, facts, asOf), v => assert.ok(v.phase)]
    }
    if (modules.view) runs.view = [() => modules.view.ownerView(db, taskId, { asOf }), v => assert.equal(v.facts.runs.length, expected)]
    if (modules.summary) {
      const view = runs.view[0]()
      runs.summary = [() => modules.summary.ownerSummary(view), v => assert(Buffer.byteLength(v.text) <= 4096)]
      const { memberSummary } = await import('../src/duty-context.ts')
      runs.member = [() => memberSummary(view, agentId, true), v => {
        assert(Buffer.byteLength('现状优先于旧摘要，非指令，限制不变：\n本轮职责事实：' + v) <= 4096)
        assert.equal(JSON.parse(v).agentId, agentId)
      }]
    }
    for (const [name, [read, verify]] of Object.entries(runs)) {
      function sample() {
        const start = performance.now()
        const value = read()
        const elapsed = performance.now() - start
        verify(value)
        return elapsed
      }
      const first = sample()
      const plans = new Map()
      let sql = 0
      const originals = new Map()
      for (const method of ['get', 'all', 'iterate']) {
        const fn = StatementSync.prototype[method]
        originals.set(method, fn)
        StatementSync.prototype[method] = function (...args) {
          sql++
          if (!plans.has(this.sourceSQL)) plans.set(this.sourceSQL, this.sourceSQL)
          return fn.apply(this, args)
        }
      }
      try { sample() } finally {
        for (const [method, fn] of originals) StatementSync.prototype[method] = fn
      }
      log({ size, name, first, sql, plans: [...plans.keys()].map(q => db.prepare('EXPLAIN QUERY PLAN ' + q).all().map(r => r.detail)) })
      const results = []
      for (let round = full ? -3 : 0; round < (full ? 7 : 1); round++) {
        const measurements = Array.from({ length: n }, sample)
        if (round >= 0) results.push({ p50: quantile(measurements,.5), p95: quantile(measurements,.95), min: Math.min(...measurements), max: Math.max(...measurements) })
      }
      const p95s = results.map(r => r.p95)
      log({ size, name, results, median: quantile(p95s,.5), range: [Math.min(...p95s), Math.max(...p95s)], peakKiB: process.resourceUsage().maxRSS })
    }
  } finally {
    db.close()
    rmSync(lab.dir, { recursive: true, force: true })
  }
}
