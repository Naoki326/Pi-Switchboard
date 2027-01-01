import assert from 'node:assert/strict'
import test from 'node:test'
import type { Task } from '../src/model.ts'
import { calls, launch, waitRun } from './fixture.ts'
import { reply } from './quote-journey.ts'

const singleSlot = new URL(`data:text/javascript,process.env.SWITCHBOARD_SLOTS='1'`)

test('拟卡待确认，重试不重复启动；另建档可查回原投入，不猜归属', { timeout: 30000 }, async t => {
  const app = await launch(undefined, { preload: singleSlot })
  t.after(app.close)
  const { request } = app
  const { id: agentId } = await request('/agents', { name: '青禾', role: '统筹', provider: 'lab', model: 'scout' })
  const ask = async (question: string) => reply(app, (await request('/mail', { agentId, requestId: question, question })).id)
  const mail = await ask('先拟交办卡，修复放映故障')
  assert.equal(mail.handoff?.status, 'pending', mail.answer!)
  const { brief, revision } = mail.handoff!
  assert.equal(brief.investment?.reason, '先恢复放映，推迟试色')
  const path = `/mail/${mail.id}/handoff`
  for (const patch of [{ reason: ' ' }, { account: '' }, { urgency: 'interactive' }, { deferUntil: '无效日期' }]) {
    await assert.rejects(request(path, { agentId, revision, action: 'edit', brief: { ...brief, investment: { ...brief.investment, ...patch } } }))
  }
  assert.deepEqual(await request('/tasks'), [])
  const confirm = { agentId, revision, action: 'start' }
  const started = await request(path, confirm)
  assert.deepEqual(await request(path, confirm), started)
  const run = await waitRun(app, started.runId, r => r.status === 'succeeded')
  assert.deepEqual(run.investment, brief.investment)
  const recorded = await ask('沿用工作 #1 的安排，另建档放映复盘')
  const tasks: Task[] = await request('/tasks')
  assert.equal(tasks.length, 2, recorded.answer!)
  const review = tasks.find(t => t.goal === '放映复盘')!
  assert.equal(review.runs.length, 0)
  assert.equal(tasks.find(t => t.id === started.taskId)!.runs.length, 1)
  const next = await request(`/tasks/${review.id}/runs`, { agentId, requestId: 'review' })
  assert.deepEqual((await waitRun(app, next.id, r => r.status === 'succeeded')).investment, brief.investment)
})

for (const project of [true, false]) test(`${project ? '同一项目' : '无项目'}私信交办三项，拆出的动画乙不抢研究甲的下一轮`, { timeout: 30000 }, async t => {
  const busy = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let first = true
  const app = await launch(undefined, { preload: singleSlot, async beforeReply() {
    if (!first) return
    first = false
    busy.resolve()
    await release.promise
  } })
  t.after(async () => { release.resolve(); await app.close() })
  const { request } = app
  const { id: agentId } = await request('/agents', { name: '青禾', role: '统筹', provider: 'lab', model: 'scout' })
  const projectId = project ? (await request('/projects', { name: '春季企划' })).id : null
  const blocker = await request('/tasks', { goal: '占住工位' })
  await request(`/tasks/${blocker.id}/runs`, { agentId, requestId: 'busy' })
  await busy.promise
  const input = { requestId: 'plan', agentId, question: `${project ? '春季企划' : '独立工作'}，制作动画甲，制作动画乙，另查研究甲。` }
  const mail = await reply(app, (await request('/mail', input)).id)
  assert.deepEqual(mail.dispositions?.map(r => r.scope), ['制作动画甲', '制作动画乙', '另查研究甲'], mail.answer!)
  const retry = await request('/mail', input)
  assert.deepEqual((await request(`/mail/${retry.id}/wake`, {})).dispositions, mail.dispositions)
  const tasks = (await request('/tasks') as Task[]).filter(task => task.id !== blocker.id)
  assert.equal(tasks.length, 3)
  for (const task of tasks) {
    assert.equal(task.projectId, projectId)
    assert.equal(task.runs.length, 1)
    assert.equal(task.runs[0].slot?.queued, true)
  }
  release.resolve()
  for (const receipt of mail.dispositions!) await waitRun(app, receipt.runId!, run => run.status === 'succeeded')
  const order = calls(app.dir).flatMap(({ input }) => input.match(/^工作目标：(动画甲|动画乙|研究甲)$/m)?.slice(1) ?? [])
  t.diagnostic(JSON.stringify(order))
  assert.deepEqual(order, ['动画甲', '研究甲', '动画乙'])
  const [firstReceipt, replay, changed] = mail.answer!.split('\n')
  assert.equal(replay, firstReceipt)
  assert.match(changed, /该范围已有处置/)
  for (const { id, goal, runs } of tasks) {
    assert.deepEqual(mail.dispositions!.find(r => r.taskId === id)?.investment, runs[0].investment)
    assert.deepEqual(runs[0].investment, { account: goal === '研究甲' ? '观众调研' : '春季样片', urgency: 'commitment',
      reason: goal === '研究甲' ? '保留本期调研窗口' : '两镜头合交一集', deferUntil: '2035-05-06T12:00:00Z' })
  }
})
