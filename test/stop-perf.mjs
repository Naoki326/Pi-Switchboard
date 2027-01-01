import assert from 'node:assert/strict'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { launch, prepare, waitRun, calls } from './fixture.ts'

// Usage: node test/stop-perf.mjs <checkout of ed96c1b> [baseline]
const old = await import(pathToFileURL(resolve(process.argv[2], 'test/fixture.ts')).href)
const sides = []
try {
  for (const boot of process.argv[3] === 'baseline' ? [old.launch] : [old.launch, launch]) {
    const app = await boot()
    sides.push({ app, response: [], settled: [] })
    await prepare(app)
    writeFileSync(join(app.dir, 'mcp.json'), JSON.stringify({ mcpServers: { fixture: {
      command: process.execPath, args: [resolve('test/mcp-fixture.mjs')],
    } } }))
    await app.request('/tasks', { goal: '核对发布回执' })
  }
  for (let i = 0; i <= 30; i++) for (const { app, response, settled } of sides) {
    const { id } = await app.request('/tasks/1/runs', { agentId: 1, requestId: String(i) })
    const deadline = Date.now() + 8000
    let approval
    while (!(approval = (await app.request('/desk')).approvals?.[0])) {
      assert.ok(Date.now() < deadline)
      await delay(20)
    }
    const start = performance.now()
    const stop = await app.request(`/runs/${id}/stop`, {})
    const elapsed = performance.now() - start
    assert.equal(stop.requested, true)
    await assert.rejects(app.request(`/approvals/${approval.id}`, { approved: true }), /已处理|已结束/)
    await waitRun(app, id, r => r.status === 'stopped', 6000)
    if (i) {
      response.push(elapsed)
      settled.push(performance.now() - start)
    }
  }
  const [base, candidate] = sides.map(({ app, response, settled }) => {
    assert.equal(calls(app.dir).length, 31)
    assert.equal(existsSync(join(app.dir, 'calls.jsonl')), false)
    const sorted = response.toSorted((a, b) => a - b)
    return { response, settled, min: sorted[0], median: sorted[14], p95: sorted[28], max: sorted[29], writes: 0 }
  })
  const limit = base.p95 * 1.2 + 100
  console.log(JSON.stringify({ node: process.version, platform: process.platform, base, candidate, limit }))
  if (candidate) assert.ok(candidate.p95 <= limit)
} finally {
  for (const { app } of sides) {
    await app.close()
    rmSync(app.dir, { recursive: true, force: true })
  }
}
