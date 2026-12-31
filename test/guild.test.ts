import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout } from 'node:timers/promises'
import type { Desk } from '../src/model.ts'
import { guild, type Envelope } from '../web/guild.ts'
import { calls, launch, waitRun } from './fixture.ts'

test('公会大厅：同人多项、部分回报、改名、仅答复和停止都沿用真实工作区记录', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const member = (name: string, role: string, model: string) => request('/agents', { name, role, provider: 'lab', model })
  const leader = await member('星河', '协调', 'lead')
  const first = await member('晨雾', '体验设计', 'scout')
  const last = await member('流水', '独立测试工程师', 'review')
  const other = await member('新月', '全栈工程师', 'scout')
  const snapshot = async (): Promise<Desk> => request('/desk')
  async function assign(goal: string, autonomous: boolean) {
    const { id } = await request('/tasks', { goal })
    const team = await request(`/tasks/${id}/team`, { revision: 0, ownerAgentId: leader.id, participantIds: [other.id] })
    const job = await request(`/tasks/${id}/runs`, {
      requestId: crypto.randomUUID(), transferId: team.teamChanges[0].id, agentId: leader.id,
      collaborate: true, autonomous, consultantIds: autonomous ? [first.id, last.id] : [],
    })
    await waitRun(app, job.id, r => r.status === 'succeeded')
    return job.id
  }
  const asking = await assign('确认部署范围', false)
  const question = (await snapshot()).tasks[0].board.find(e => e.kind === 'question')!
  const parent = await assign('比较启动条件', true)
  await request('/tasks/2/archive', { archived: true })
  await request('/agents/' + last.id, { ...last, name: '改名后' })
  let desk = await snapshot()
  const deadline = Date.now() + 10000
  while (!desk.tasks[0].reviews.some(r => r.status === 'succeeded') && Date.now() < deadline) {
    await setTimeout(60)
    desk = await snapshot()
  }
  const { members, decisions } = guild(desk)
  assert.deepEqual(members.map(m => m.state), ['waiting', 'reported', 'working', 'idle'])
  assert.deepEqual(members.map(m => m.station), ['map', 'design', 'inspect', 'rest'])
  assert.equal(members[0].workCount, 2)
  assert.deepEqual(members[0].activities.map(a => a.href), [`#desk/1/${asking}`, `#desk/2/${parent}`])
  assert.equal(members[0].activities[1].detail, '在等 改名后 的回报')
  assert.equal(members[1].activities[0].href, `#desk/2/${parent}`)
  assert.equal(members[2].activities[0].href, `#desk/2/${parent}`)
  assert.equal(decisions[0].detail, question.text)
  assert.equal(decisions[0].taskId, 1)
  assert.deepEqual(members[0].activities.map(a => [a.taskId, !!a.execution]), [[1, false], [2, true]])
  assert.deepEqual(members[1].responsibilities, [])
  assert.equal(members[1].activities[0].execution, 'assignment')
  assert.equal(members[1].activities[0].recipientId, leader.id)
  assert.equal(members[3].activities[0].label, '持续参与')

  const queued = structuredClone(desk)
  const review = queued.tasks[0].reviews.find(r => r.agentId === last.id)!
  review.slot = { queued: true, position: 2, busy: 1, limit: 1, lastProgressAt: review.startedAt }
  const pending = guild(queued).members[2]
  assert.equal(pending.state, 'waiting')
  assert.equal(pending.activities[0].execution, 'assignment')
  assert.equal(pending.activities[0].label, '排队中')
  review.status = 'failed'
  const failed = guild(queued).members[2]
  assert.equal(failed.state, 'idle')
  assert.equal(failed.workCount, 0)
  assert.equal(failed.activities[0].label, '分工 · 执行失败')
  assert.equal(failed.activities[0].kind, 'related')

  // A synchronous review blocks a still-running parent. Its reviewer may also await a letter.
  const nested = structuredClone(desk)
  const [task] = nested.tasks
  const child = task.reviews.find(r => r.agentId === last.id)!
  Object.assign(task.runs[0], { status: 'running', nextStep: null })
  child.assignment = null
  task.consultations.push({ id: 1, agentId: other.id, runId: child.id, status: 'queued',
    fromName: last.name, toName: other.name, createdAt: child.startedAt })
  const sync = guild(nested).members
  assert.equal(sync[0].activities[1].detail, '在等 改名后 的复核')
  assert.equal(sync[2].state, 'waiting')
  assert.equal(sync[2].activities[0].detail, '在等 新月 的回信')
  assert.equal(sync[3].state, 'idle')
  task.consultations[0].status = 'running'
  assert.equal(guild(nested).members[3].activities[0].href, `#desk/2/${parent}`)
  task.consultations[0].status = 'succeeded'
  child.lastActivity = '读取文件'
  const replied = guild(nested).members
  assert.equal(replied[2].state, 'working')
  assert.match(replied[2].activities[0].detail!, /最近活动：读取文件/)
  assert.equal(replied[3].state, 'reported')
  child.status = 'succeeded'
  const resumed = guild(nested).members[0]
  assert.equal(resumed.state, 'working')
  assert.deepEqual(resumed.activities.map(a => a.kind), ['decision', 'working'])
  const before = calls(app.dir).length
  await request(`/board/${question.id}/answer`, { text: '只看离线环境', resume: false })
  const answered = guild(await snapshot())
  assert.equal(answered.decisions.length, 0)
  assert.ok(answered.members[0].activities.some(a => a.label === '已答复 · 可继续'))
  assert.equal(calls(app.dir).length, before)
  await request(`/runs/${parent}/stop`, {})
  assert.equal(guild(await snapshot()).members[0].state, 'idle')

  // Starting a fresh run is not the same as resuming the answered question.
  const delivery = await request('/tasks/1/runs', {
    requestId: crypto.randomUUID(), transferId: desk.tasks[1].runs[0].transferId,
    agentId: leader.id, collaborate: true, consultantIds: [],
  })
  await waitRun(app, delivery.id, r => r.status === 'succeeded')
  const afterDelivery = await snapshot()
  const latest = guild(afterDelivery).members[0]
  assert.deepEqual(latest.activities.map(a => [a.label, a.href]), [
    ['已答复 · 可继续', `#desk/1/${asking}`], ['已交付', `#desk/1/${delivery.id}`],
  ])
  // Two links into one task are not two separate jobs.
  const same = afterDelivery.tasks[1]
  same.board.find(e => e.id === question.id)!.answer = null
  same.runs[0].status = 'running'
  const concurrent = guild(afterDelivery).members[0]
  assert.equal(concurrent.workCount, 1)
  assert.deepEqual(concurrent.activities.map(a => a.kind), ['decision', 'working'])
  assert.deepEqual(concurrent.responsibilities.map(t => t.id), [1])
  assert.deepEqual(concurrent.activities.filter(a => a.execution).map(a => a.href), [`#desk/1/${delivery.id}`])
  await request('/tasks/1/accept', { runId: delivery.id })
  const accepted = guild(await snapshot()).members[0]
  assert.equal(accepted.state, 'idle')
  assert.equal(accepted.workCount, 0)
  assert.deepEqual(accepted.responsibilities, [])
  assert.ok(!accepted.activities.some(a => a.taskId === 1))
})

test('公会大厅：负责人汇总时保留上轮回报，新一轮只显示本轮回信', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  for (const [name, model] of [['甲', 'lead'], ['乙', 'scout'], ['丙', 'scout']]) {
    await request('/agents', { name, model, role: '调研', provider: 'lab' })
  }
  await request('/tasks', { goal: '调研本地协作框架' })
  const team = await request('/tasks/1/team', { revision: 0, ownerAgentId: 1, participantIds: [2, 3] })
  const first = await request('/tasks/1/runs', {
    requestId: 'start', transferId: team.teamChanges[0].id, agentId: 1,
    collaborate: true, autonomous: true, consultantIds: [2, 3],
  })
  let desk: Desk = await request('/desk')
  const deadline = Date.now() + 15000
  while (!desk.tasks[0].consultations.some(m => m.status === 'running') && Date.now() < deadline) {
    await setTimeout(50)
    desk = await request('/desk')
  }
  const [task] = desk.tasks
  assert.equal(task.runs[0].resumedFrom, first.id)
  const { members } = guild(desk)
  assert.deepEqual(members.map(m => m.state), ['waiting', 'working', 'idle'])
  assert.equal(members[0].activities[0].detail, '在等 乙 的回信')
  assert.equal(members[1].workCount, 1)
  assert.deepEqual(members[1].activities.map(a => a.label), ['正在回信'])
  assert.deepEqual(members[1].responsibilities.map(t => t.id), [task.id])
  assert.equal(members[1].activities[0].execution, 'consultation')
  assert.equal(members[1].activities[0].taskId, task.id)
  assert.deepEqual(members[1].envelopes, [])
  assert.ok(!JSON.stringify(members).includes((await request('/mail'))[0].question))

  // Rewind to the short interval between collecting reports and dispatching again.
  task.consultations = []
  Object.assign(task.runs[0], { status: 'running', nextStep: null })
  assert.deepEqual(guild(desk).members.map(m => m.state), ['working', 'reported', 'reported'])
})

test('公会大厅：只读信封、管理和计划委派不唤醒，工作流决定不冒认成员', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const profile = { name: '同名', role: '全栈工程师', provider: 'lab', model: 'scout' }
  const { id } = await request('/agents', profile)
  const second = await request('/agents', profile)
  await request('/tasks', { goal: '仅记录', agentId: id })
  const question = '不应出现在场景的原信'
  await request('/mail', { agentId: id, requestId: 'private', question })
  const desk: Desk = await request('/desk')
  const mail = await request('/mail')
  assert.deepEqual(guild(desk, mail).members.map(m => m.state), ['idle', 'idle'])
  assert.equal(guild(desk, mail).members[0].activities[0].label, '计划委派')
  mail[0].status = 'running'
  desk.tasks[0].workflowStatus = 'approval'
  const view = guild(desk, mail)
  assert.equal(view.decisions[0].href, '#capabilities/workflows/1')
  assert.equal(view.decisions[0].taskId, 1)
  assert.deepEqual(view.members[0].responsibilities, [])
  assert.deepEqual(view.members[1].envelopes, [])
  assert.ok(view.members[0].activities.every(a => !a.execution))
  assert.deepEqual(view.members.map(m => m.station), ['workshop', 'rest'])
  assert.ok(!JSON.stringify(view).includes(question))
  await request(`/agents/${id}/delete`, {})
  assert.deepEqual(guild(await request('/desk'), mail).members.map(m => m.agent.id), [second.id])
  assert.deepEqual(calls(app.dir), [])
})

test('公会大厅：同一人负责并参与甲、持续参与乙、仅执行丙，同时有独立咨询', async t => {
  const reply = Promise.withResolvers<void>()
  let hold = false
  const app = await launch(undefined, { beforeReply: async () => { if (hold) await reply.promise } })
  t.after(() => { reply.resolve(); return app.close() })
  const { request } = app
  const profile = { name: '同名', role: '调研', provider: 'lab', model: 'scout' }
  const a = await request('/agents', profile)
  const b = await request('/agents', profile)
  async function task(goal: string, ownerAgentId: number, participantIds: number[]) {
    const { id } = await request('/tasks', { goal })
    await request(`/tasks/${id}/team`, { revision: 0, ownerAgentId, participantIds })
    return id
  }
  const owned = await task('甲', a.id, [a.id])
  const shared = await task('乙', b.id, [a.id])
  const delegated = await task('丙', b.id, [])
  const delivery = await request(`/tasks/${owned}/runs`, { requestId: 'deliver', agentId: a.id })
  await waitRun(app, delivery.id, r => r.status === 'succeeded')
  hold = true
  const current = await request(`/tasks/${delegated}/runs`, { requestId: 'investigate', agentId: a.id })
  const desk: Desk = await request('/desk')
  reply.resolve()
  await waitRun(app, current.id, r => r.status === 'succeeded')
  const [member] = guild(desk, [{
    id: 4, agentId: a.id, taskId: null, status: 'running', createdAt: current.startedAt, replyTo: null,
  }]).members
  assert.deepEqual(member.responsibilities.map(t => [t.id, t.ownerAgentId, t.participantIds]), [
    [shared, b.id, [a.id]], [owned, a.id, [a.id]],
  ])
  assert.deepEqual(member.activities.filter(a => a.execution).map(a => [a.taskId, a.href]), [[delegated, `#desk/${delegated}/${current.id}`]])
  assert.equal(member.activities.find(a => a.taskId === owned)?.label, '已交付')
  assert.equal(member.activities.find(a => a.taskId === shared)?.label, '持续参与')
  assert.equal(member.envelopes[0].id, 4)
  assert.equal(member.workCount, 2)
})

test('公会大厅：独立咨询每个话题只显示最新信封，并发分支分别计数，不传正文', () => {
  const agent = { id: 1, name: '甲', role: '调研', provider: 'lab', model: 'scout' }
  function letter(id: number, replyTo: number | null, status: Envelope['status']) {
    return { id, replyTo, status, createdAt: `2026-01-01T00:00:0${id}.000Z`, agentId: agent.id, taskId: null,
      fromId: null, question: '私人提问', answer: '私人回答', error: '私人错误' }
  }
  const letters = [
    letter(1, null, 'succeeded'), letter(4, 2, 'running'), letter(2, 1, 'succeeded'),
    letter(3, null, 'failed'), letter(5, 1, 'running'), letter(6, null, 'queued'),
    { ...letter(7, null, 'running'), taskId: 9 }, { ...letter(8, null, 'running'), fromId: 2 },
  ]
  const [member] = guild({ agents: [agent], tasks: [] }, letters).members
  assert.deepEqual(member.envelopes, [
    { id: 6, agentId: 1, taskId: null, status: 'queued', createdAt: '2026-01-01T00:00:06.000Z', replyTo: null },
    { id: 5, agentId: 1, taskId: null, status: 'running', createdAt: '2026-01-01T00:00:05.000Z', replyTo: 1 },
    { id: 3, agentId: 1, taskId: null, status: 'failed', createdAt: '2026-01-01T00:00:03.000Z', replyTo: null },
  ])
  assert.equal(member.state, 'working')
  assert.equal(member.workCount, 2)
  assert.deepEqual(member.activities.map(a => a.href), ['#mail/5', '#mail/4'])
  assert.ok(member.activities.every(a => a.taskId === undefined && !a.execution))
  assert.ok(!JSON.stringify(member).includes('私人'))
})
