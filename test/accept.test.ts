import assert from 'node:assert/strict'
import test from 'node:test'
import { launch, waitRun, calls, prepare } from './fixture.ts'

test('补充携带目标、原成果和要求，人工验收后归档重启仍能复核', async t => {
  const app = await launch()
  t.after(app.close)
  const goal = '阅读 README.md'
  const question = '请补充核对 src/start.ts'
  const config = await prepare(app)
  await app.request('/tasks', { goal, ...config })
  const path = '/tasks/1/runs'
  const first = await app.request(path, { requestId: 'first', agentId: config.agentId })
  const one = await waitRun(app, first.id, r => r.status === 'succeeded')
  const body = { requestId: 'more', question, agentId: config.agentId }
  const second = await app.request(path, body)
  assert.notEqual(first.id, second.id)
  const two = await waitRun(app, second.id, r => r.status === 'succeeded')
  assert.equal(two.question, question)
  assert.notEqual(one.sessionId, two.sessionId)
  assert.match(two.output, /loadOrders/)
  assert.match(one.output, /订单看板/)
  const [original, followUp] = calls(app.dir)
  assert.ok(original.input.includes(goal))
  assert.ok(followUp.input.includes(goal))
  assert.ok(followUp.input.includes(one.output))
  assert.ok(followUp.input.includes(question))
  const [pending] = await app.request('/tasks')
  assert.equal(pending.acceptedAt, null)
  await app.request('/tasks/1/accept', {})
  const [accepted] = await app.request('/tasks')
  assert.ok(accepted.acceptedAt)
  await app.request('/tasks/1/accept', {})
  await app.request('/tasks/1/archive', { archived: true })
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  assert.equal((await next.request(path, body)).id, second.id)
  await assert.rejects(next.request(path, { requestId: 'late' }), /已验收/)
  const [record] = await next.request('/tasks')
  assert.equal(record.acceptedAt, accepted.acceptedAt)
  assert.ok(record.archivedAt)
  assert.equal(record.owner, '我')
  assert.deepEqual(record.runs, [two, one])
  assert.equal(calls(app.dir).length, 2)
})
