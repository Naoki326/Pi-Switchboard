import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout } from 'node:timers/promises'
import { calls, launch, waitRun } from './fixture.ts'
import type { Task } from '../src/model.ts'

async function research(app: Awaited<ReturnType<typeof launch>>, reviewer = 'scout') {
  const { request } = app
  const member = (name: string, model: string) => request('/agents', { name, role: '框架调研', provider: 'lab', model })
  const a = await member('北辰', 'lead'), b = await member('林深', reviewer), c = await member('青禾', 'scout')
  await request('/tasks', { goal: '调研本地部署多 Agent 协作框架', criteria: '比较运行依赖' })
  const task = async (): Promise<Task> => (await request('/desk')).tasks[0]
  const setOwner = async (ownerAgentId: number | null) => request('/tasks/1/team', {
    revision: (await task()).teamChanges.at(-1)?.id ?? 0, ownerAgentId, participantIds: [c.id, b.id], note: '优先验证断网启动',
  })
  await setOwner(a.id)
  const advance = { requestId: 'lead', agentId: a.id, transferId: (await task()).teamChanges[0].id,
    collaborate: true, consultantIds: [b.id] }
  return { task, a, b, c, setOwner, advance }
}

test('负责人自行组织复核，回到原工作等待人工决定，恢复后只交付一次', async t => {
  const app = await launch()
  t.after(app.close)
  const { task, a, b, c, advance } = await research(app)
  const start = (body: object) => app.request('/tasks/1/runs', body)
  await assert.rejects(start({ ...advance, agentId: c.id }), /负责人/)
  assert.deepEqual(calls(app.dir), [])
  const [one, two] = await Promise.all([start(advance), start(advance)])
  assert.equal(one.id, two.id)
  const first = await waitRun(app, one.id, r => r.status === 'succeeded')
  const waiting = await task()
  assert.equal(waiting.ownerAgentId, a.id)
  assert.deepEqual(waiting.participantIds, [c.id, b.id])
  assert.equal(waiting.runs.length, 1)
  const [review] = waiting.reviews
  assert.equal(review.parentRunId, one.id)
  assert.equal(review.agentId, b.id)
  assert.equal(review.status, 'succeeded')
  assert.notEqual(first.sessionId, review.sessionId)
  assert.equal(review.cwd, null)
  const evidence = waiting.board.find(e => e.runId === review.id)!
  assert.equal(evidence.author, b.name)
  assert.match(evidence.text, /断网/)
  assert.ok(waiting.board.some(e => e.agentId === a.id && e.kind === 'note' && e.text.includes('断网')))
  const question = waiting.board.find(e => e.kind === 'question')!
  assert.equal(question.agentId, a.id)
  assert.equal(waiting.acceptedAt, null)
  const requests = calls(app.dir)
  assert.deepEqual(requests.map(r => r.model), ['lead','scout'])
  assert.match(requests[0].input, /优先验证断网启动/)
  assert.match(requests[1].input, /比较运行依赖/)
  const answer = '/board/' + question.id + '/answer'
  const text = '优先完全离线 ' + crypto.randomUUID()
  await app.request(answer, { text, resume: false })
  assert.equal(calls(app.dir).length, 2)
  await assert.rejects(app.request('/tasks/1/accept', { runId: review.id }))
  await assert.rejects(start({ agentId: a.id, requestId: 'more', sourceRunId: review.id, question: '补充' }))
  const resume = () => app.request(answer, { text, resume: true })
  const [p,q] = await Promise.all([resume(), resume()])
  assert.equal(p.id, q.id)
  const last = await waitRun(app, p.id, r => r.status === 'succeeded')
  assert.equal(last.transferId, first.transferId)
  assert.ok(last.output.includes(text))
  const continuation = calls(app.dir)[2]
  assert.match(JSON.stringify(continuation.messages), /断网启动与本地运行/)
  assert.doesNotMatch(continuation.input, /断网启动与本地运行|先按本地推理/)
  assert.equal(continuation.input.split(text).length, 2)
  assert.equal(calls(app.dir).length, 3)
  await app.request('/tasks/1/accept', { runId: last.id })
  assert.equal((await task()).acceptedRunId, last.id)
})

test('接回并转交后不复用旧授权，新负责人能读决定，不接管旧会话', async t => {
  const app = await launch()
  t.after(app.close)
  const { task, a, c, advance, setOwner } = await research(app)
  const { id } = await app.request('/tasks/1/runs', { ...advance, consultantIds: [] })
  await waitRun(app, id, r => r.status === 'succeeded')
  const entry = (await task()).board.find(e => e.kind === 'question')!
  await setOwner(null)
  await setOwner(a.id)
  const path = '/board/' + entry.id + '/answer'
  await app.request(path, { text: '先试离线', resume: false })
  await assert.rejects(app.request(path, { text: '先试离线', resume: true }), /负责人/)
  await assert.rejects(app.request('/tasks/1/runs', { ...advance, requestId: 'late' }), /负责人/)
  assert.equal(calls(app.dir).length, 1)
  await setOwner(c.id)
  const changed = await task()
  const second = await app.request('/tasks/1/runs', { ...advance, agentId: c.id, requestId: 'new',
    transferId: changed.teamChanges.at(-1)!.id, consultantIds: [] })
  const done = await waitRun(app, second.id, r => r.status === 'succeeded')
  assert.match(calls(app.dir)[1].input, /先试离线/)
  assert.notEqual(done.sessionId, changed.runs[0].sessionId)
  assert.equal(done.agentId, c.id)
  assert.equal((await task()).reviews.length, 0)
})

test('复核期间接回，仅停止该次负责人的推进和下属复核', async t => {
  const app = await launch()
  t.after(app.close)
  const { task, advance, setOwner } = await research(app, 'review')
  const { id } = await app.request('/tasks/1/runs', advance)
  const deadline = Date.now() + 15000
  while (!(await task()).reviews.length && Date.now() < deadline) await setTimeout(50)
  assert.equal((await task()).reviews[0].status, 'running')
  await setOwner(null)
  await waitRun(app, id, r => r.status === 'stopped')
  const end = await task()
  assert.equal(end.owner, '我')
  assert.equal(end.reviews[0].status, 'stopped')
  assert.ok(!end.board.some(e => e.kind === 'question' || e.runId === end.reviews[0].id))
})
