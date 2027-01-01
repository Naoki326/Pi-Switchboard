import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { temporaryRoot } from './fixture.ts'

const baseline = process.env.ARTIFACT_MAIN
if (!baseline) throw Error('需要 ARTIFACT_MAIN 指向旧主干')
const text = '演练报告。按每月 23 元核算，全年 276 元。\n'.repeat(512)
const draft = { formatVersion: 1, title: '同一份文稿', assets: [], sections: [
  { id: 'report', title: '原文', blocks: [{ id: 'body', kind: 'text', text }] },
] }
async function bench(root: string) {
  const load = (file: string) => import(pathToFileURL(resolve(root, file)).href)
  const { launch }: typeof import('./fixture.ts') = await load('test/fixture.ts')
  const { prepareArtifact }: typeof import('../src/artifacts/finalize.ts') = await load('src/artifacts/finalize.ts')
  const dir = temporaryRoot('submission-bench-')
  let start = 0
  const app = await launch(dir, { async beforeReply() {
    const row = db.prepare(`SELECT id FROM runs WHERE status='running' AND id NOT IN (SELECT runId FROM artifact_drafts)`).get()
    if (row) await prepareArtifact(db, dir, String(row.id), undefined, draft)
    // Last loopback response precedes verification and the atomic handback. Exclude scheduling and prior tool turns.
    start = performance.now()
  } })
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { timeout: 3000 })
  const { id: agentId } = await app.request('/agents', { name: '编辑', role: '核对原文', provider: 'lab', model: 'scout' })
  const samples: number[] = []
  return {
    async run(i: number) {
      const { id: taskId } = await app.request('/tasks', { goal: '比较协作框架' })
      const request = { agentId, requestId: `submit-${i}` }
      const path = `/tasks/${taskId}/runs`
      const { id } = await app.request(path, request)
      const deadline = Date.now() + 10000
      let status: string
      do {
        await delay(1)
        const [task] = await app.request('/tasks')
        assert.equal(task.runs[0].id, id)
        status = task.runs[0].status
      } while (status === 'running' && Date.now() < deadline)
      assert.equal(status, 'succeeded')
      const read = await app.request(`/runs/${id}/artifact/sections/report`)
      const ms = performance.now() - start
      assert.equal(read.blocks[0].text, text)
      const count = () => db.prepare('SELECT count(*) n FROM artifacts').get()!.n
      const before = count()
      assert.equal(before, i + 1)
      assert.equal((await app.request(path, request)).id, id)
      assert.equal(count(), before)
      if (i >= 3) samples.push(ms)
    },
    result() {
      assert.equal(samples.length, 30)
      const sorted = samples.toSorted((a, b) => a - b)
      return { samples, p95: sorted[28], median: sorted[14], min: sorted[0], max: sorted[29] }
    },
    async close() { db.close(); await app.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}
const old = await bench(baseline)
try {
  const candidate = await bench('.')
  try {
    for (let i = 0; i < 33; i++) { await old.run(i); await candidate.run(i) }
    const base = old.result(), current = candidate.result(), limit = base.p95 * 1.2 + 100
    console.log(JSON.stringify({ node: process.version, platform: process.platform, bytes: Buffer.byteLength(text), concurrency: 1,
      unit: 'ms', base, current, limit, additionalCopiesOnReplay: 0 }))
    assert.ok(current.p95 <= limit)
  } finally { await candidate.close() }
} finally { await old.close() }
