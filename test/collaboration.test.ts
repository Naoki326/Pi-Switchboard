import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout } from 'node:timers/promises'
import { calls, launch, messages, prepare, waitRun } from './fixture.ts'
import { sameProvider } from './work-provider.ts'
import type { Task } from '../src/model.ts'

async function work(app: Awaited<ReturnType<typeof launch>>, model = 'scout') {
  const { agentId, projectId } = await prepare(app, app.project, 'lead')
  const member = await app.request('/agents', { name: '林深', role: '追踪调用', provider: 'lab', model })
  const { id } = await app.request('/tasks', { agentId, projectId, goal: '检查订单首屏' })
  const input = { agentId, requestId: 'delegate', collaborate: true, consultantIds: [member.id] }
  const run = await app.request(`/tasks/${id}/runs`, input)
  return { run, input, id }
}

test('主动咨询只返回给发件人；待决问题重启可答，只记录不启动，重复继续同一份工作一次', async t => {
  const launchWorkbench = await sameProvider(t)
  const app = await launchWorkbench()
  const { run, input } = await work(app)
  const first = await waitRun(app, run.id, r => r.status === 'succeeded')
  const [mail] = await app.request('/mail')
  assert.equal(mail.runId, run.id)
  assert.equal(mail.status, 'succeeded')
  assert.equal(mail.agentId, input.consultantIds[0])
  assert.notEqual(first.sessionId, mail.sessionId)
  assert.ok(messages(app.dir, mail.sessionId).some(m => m.toolName === 'read'))
  assert.match(mail.answer, /loadOrders/)
  const [task]: Task[] = await app.request('/tasks')
  assert.deepEqual(task.board.map(e => e.kind), ['note','note','question'])
  assert.match(task.board[1].text, /第 3、4 行/)
  assert.doesNotMatch(JSON.stringify(task.board), /模拟摘录/)
  const question = task.board[2]
  assert.equal(question.runId, first.id)
  assert.equal(task.acceptedAt, null)
  await assert.rejects(app.request('/tasks/1/accept', { runId: first.id }), /成果|答复/)
  await assert.rejects(app.request('/tasks/1/runs', { ...input, requestId: 'more', question: '补充', sourceRunId: first.id }))
  await app.close()
  const next = await launchWorkbench()
  assert.equal(calls(next.dir).length, 2)
  const answer = '/board/' + question.id + '/answer'
  const text = '只看静态证据 ' + crypto.randomUUID()
  await next.request(answer, { text, resume: false })
  assert.equal(calls(next.dir).length, 2)
  await assert.rejects(next.request(answer, { text: '冲突', resume: true }), /已答复/)
  await next.request('/agents/' + input.agentId, { name: '改名', role: '其他', provider: 'lab', model: 'removed' })
  const resume = () => next.request(answer, { text, resume: true })
  const [a,b] = await Promise.all([resume(), resume()])
  assert.ok(a.id && a.id === b.id)
  const last = await waitRun(next, a.id, r => r.status === 'succeeded')
  assert.equal(last.replyTo, question.id)
  assert.equal(last.model, 'lead')
  assert.ok(last.output.includes(text))
  assert.match(last.output, /第 3、4 行/)
  assert.equal(last.sessionId, first.sessionId)
  assert.equal(last.sessionFrom, first.id)
  const requests = calls(next.dir)
  assert.equal(requests.length, 3)
  assert.ok(requests[2].input.endsWith(`本轮答复的是黑板 #${question.id}\n本次继续依据：${text}`))
  assert.ok(!requests[2].input.includes(question.text))
  assert.ok(JSON.stringify(requests[2].messages).includes(question.text))
  assert.doesNotMatch(requests[2].input, /模拟摘录/)
  await assert.rejects(next.request('/tasks/1/accept', { runId: first.id }), /成果/)
  await next.request('/tasks/1/accept', { runId: last.id })
  assert.equal((await resume()).id, a.id)
  const [result] = await next.request('/tasks')
  assert.equal(result.acceptedRunId, last.id)
  assert.equal(result.board[2].continuationId, a.id)
  assert.equal(result.owner, '我')
})

test('中止正在咨询的工作连同原咨询一起停止，不影响同一个成员的另一项独立执行', async t => {
  const app = await launch()
  t.after(app.close)
  const { run, input } = await work(app, 'review')
  const deadline = Date.now() + 15000
  while (!(await app.request('/mail')).length && Date.now() < deadline) await setTimeout(60)
  assert.equal((await app.request('/mail'))[0].status, 'running')
  await app.request('/tasks', { goal: '另一项', projectId: 1 })
  const other = await app.request('/tasks/2/runs', { agentId: input.consultantIds[0], requestId: 'other' })
  await app.request('/runs/' + run.id + '/stop', {})
  await waitRun(app, run.id, r => r.status === 'stopped')
  await waitRun(app, other.id, r => r.status === 'succeeded')
  assert.equal((await app.request('/mail'))[0].status, 'stopped')
  const [,task]: Task[] = await app.request('/tasks')
  assert.ok(!task.board.some(e => e.kind === 'question'))
})
