import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { OutcomeEvent } from '../src/outcome-receipts.ts'
import { ownerSummary } from '../src/owner-summary.ts'
import { ownerView } from '../src/owner-view.ts'
import { launch, prepare } from './fixture.ts'
import { receiptSource } from './owner-receipt-fixture.ts'

test('同一工作按签收归组，重复签收只计一次，归属冲突不猜测', { timeout: 45000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { request, dir, url } = app
  const { projectId, agentId } = await prepare(app)
  const { id: editor } = await request('/agents', { name: '编辑', role: '配音', provider: 'lab', model: 'scout' })
  const { id: rootId } = await request('/tasks', { projectId, goal: '制作节目' })
  await request(`/tasks/${rootId}/team`, { ownerAgentId: agentId, revision: 0, participantIds: [] })
  const { id: taskId } = await request(`/tasks/${rootId}/children`, { goal: '制作第一期' })
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true, timeout: 3000 })
  t.after(() => db.close())
  async function run(actorId: number, requestId: string) {
    const { runId } = await request(`/tasks/${taskId}/internal-runs`, {
      agentId: actorId, requestId, label: requestId, instruction: '检查工具名单，不执行操作', files: {},
    })
    await t.waitFor(async () => {
      assert.equal((await request(`/runs/${runId}/internal`)).status, 'succeeded')
    }, { timeout: 10000, interval: 50 })
    return { runId, actorId }
  }
  const review = await run(agentId, 'review')
  const voice = await run(editor, 'voice')
  const post = receiptSource(dir, rootId, projectId)
  const common = { taskId, at: Date.now(), revision: 'v1', sequence: 1, status: '签收' }
  const first = { ...common, ...review, kind: '编审', group: '编审组' }
  const second = { ...common, ...voice, kind: '配音', group: '配音组' }
  let watermark = 0
  async function submit(...events: OutcomeEvent[]) {
    await post(url, { source: 'sample', projectId, rootId, coverage: 'partial', watermark: ++watermark, events })
  }
  const lines = () => ownerSummary(ownerView(db, rootId)).sections
    .map(([, text]) => text).filter(text => text.includes('条线）成功执行'))
  await submit({ ...first, eventId: 'a', objectId: 'a', ref: 'receipt:a' },
    { ...second, eventId: 'b', objectId: 'b', ref: 'receipt:b' })
  const distinct = ['编审组（1 条线）成功执行：本人 1。', '配音组（1 条线）成功执行：编辑 1。']
  assert.deepEqual(lines(), distinct)

  const other = await run(agentId, 'unbound')
  await submit({ ...first, eventId: 'c', objectId: 'c', ref: 'receipt:c' })
  assert.deepEqual(lines(), distinct)
  await submit({ ...first, revision: 'v2', eventId: 'd', objectId: 'd', ref: 'receipt:d' })
  assert.deepEqual(lines(), [distinct[1]])
  assert.match(ownerSummary(ownerView(db, rootId)).text, /本人署名成功 2 次/)

  await submit({ ...first, ...other, at: Date.now(), revision: 'v2', sequence: 2, eventId: 'e', objectId: 'd', ref: 'receipt:e' })
  assert.deepEqual(lines(), [`sample v1 · ${distinct[0]}`, distinct[1], `sample v2 · ${distinct[0]}`])
})
