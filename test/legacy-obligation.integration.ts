import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { calls, launch, waitRun } from './fixture.ts'

// Point LEGACY_BASE at a checkout of 1056896 with its test dependencies installed.
const base = process.env.LEGACY_BASE

test('旧版中断意见只由现任显式补办，按原号和当前要求交回，不重投旧会话', { skip: !base }, async t => {
  const old: typeof import('./fixture.ts') = await import(pathToFileURL(join(base!, 'test/fixture.ts')).href)
  let interrupt = false
  const before = await old.launch(undefined, { beforeReply: async () => {
    if (interrupt) await new Promise(() => {})
  } })
  const { dir, request } = before
  const { agentId } = await old.prepare(before)
  await request('/tasks', { goal: '核对导出说明', criteria: '原条件' })
  const team = await request('/tasks/1/team', { ownerAgentId: agentId, revision: 0, participantIds: [] })
  const ownerChangeId = team.teamChanges.at(-1).id
  const source = await request('/tasks/1/runs', { requestId: 'source', agentId })
  await old.waitRun(before, source.id, r => r.status === 'succeeded')
  interrupt = true
  const { id } = await request('/tasks/1/runs', { agentId, requestId: 'opinion', question: '修订说明并补上条件',
    sourceRunId: source.id, review: { ownerChangeId, projectId: null, revision: null } })
  await old.waitRun(before, id, () => old.calls(dir).length === 2)
  await before.close()
  const original = () => {
    const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
    try { return db.prepare('SELECT intent FROM runs WHERE id=?').get(id)!.intent } finally { db.close() }
  }
  const intent = original()
  assert.equal(JSON.parse(String(intent)).decisions, undefined)
  const app = await launch(dir)
  t.after(app.close)
  const lost = await waitRun(app, id, r => r.status === 'interrupted')
  assert.equal(lost.feedback?.id, id)
  assert.equal(lost.promptDeliveryState, 'received')
  assert.equal(calls(dir).length, 2)
  const retry = (body: object) => app.request(`/runs/${id}/retry`, body)
  await assert.rejects(retry({ requestId: 'no-owner' }))
  await assert.rejects(retry({ requestId: 'wrong', ownerChangeId: ownerChangeId + 1 }))
  const { decision } = await app.request('/tasks/1/requirements', { key: '1:1', decision: 0, text: '仅核实已付款的两笔' })
  assert.equal(calls(dir).length, 2)
  const order = { requestId: 'manual', ownerChangeId }
  const next = await retry(order)
  assert.equal((await retry(order)).id, next.id)
  const done = await waitRun(app, next.id, r => r.status === 'succeeded')
  assert.equal(done.feedback?.id, id)
  assert.equal(done.sourceRunId, source.id)
  assert.equal(done.feedback?.response?.kind, 'report')
  assert.equal(done.submission?.kind, 'formal')
  assert.equal(done.submission?.requirements.find(i => i.key === '1:1')?.decision, decision)
  assert.notEqual(done.sessionId, lost.sessionId)
  assert.match(calls(dir).at(-1)!.input, /仅核实已付款的两笔/)
  assert.equal(calls(dir).length, 3)
  assert.equal(original(), intent)
  assert.equal((await app.request('/tasks'))[0].runs.length, 3)
})
