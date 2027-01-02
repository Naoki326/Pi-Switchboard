import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { launch, waitRun } from './fixture.ts'

test('Pi advertises a nested draft, and a rejected replacement cannot deliver the earlier draft', { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { id: agentId } = await app.request('/agents', { name: '编辑', role: '编辑文稿', provider: 'lab', model: 'scout' })
  const { id: taskId } = await app.request('/tasks', { goal: '无效换稿不能交付旧稿' })
  const { id } = await app.request(`/tasks/${taskId}/runs`, { requestId: 'draft-contract', agentId })
  const run = await waitRun(app, id, r => r.status !== 'running')
  assert.equal(run.status, 'failed')
  assert.match(run.error ?? '', /作品未封存/)
  const report = await app.request(`/runs/${id}/report`)
  const first = JSON.parse(readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').split('\n')[0])
  const draft = first.tools.find((tool: { function: { name: string } }) => tool.function.name === 'prepare_artifact')
    .function.parameters.properties.draft
  assert.equal(draft.type, 'object')
  assert.ok(draft.required.includes('sections'))
  assert.equal(draft.properties.sections.items.properties.blocks.type, 'array')
  assert.deepEqual(report.events.filter((event: { tool: string }) => event.tool === 'prepare_artifact')
    .map((event: { failed: number }) => event.failed), [0, 1])
  assert.equal(run.submission, undefined)
  assert.equal(report.hasArtifact, false)
})
