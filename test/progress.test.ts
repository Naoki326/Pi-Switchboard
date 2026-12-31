import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Mail } from '../src/mail.ts'
import type { Task } from '../src/model.ts'
import { launch, prepare, waitRun } from './fixture.ts'

type App = Awaited<ReturnType<typeof launch>>
async function ask(app: App, question: string, replyTo?: number): Promise<Mail> {
  const { id } = await app.request('/mail', { agentId: 1, question, replyTo, requestId: crypto.randomUUID() })
  await app.request(`/mail/${id}/wake`, {})
  for (let i = 0; i < 300; i++) {
    const mail = (await app.request('/mail') as Mail[]).find(m => m.id === id)!
    if (mail.status === 'succeeded') return mail
    assert.equal(mail.status, 'running', mail.error ?? '')
    await delay(50)
  }
  throw Error('等待工作查询超时')
}

async function lookup(app: App, taskId: number) {
  const original = await ask(app, `工作 #${taskId} 谁在跟进？`)
  const reply = await ask(app, `核对现行工作 task_get ${taskId}`, original.id)
  return JSON.parse(JSON.parse(reply.answer!).content[0].text)
}

test('task_get 区分负责人、仍在执行的分工和失败的尝试，保留已有交付与下一步', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const { agentId } = await prepare(app)
  const member = (name: string, model: string) => request('/agents', { name, role: '调研', provider: 'lab', model })
  const a = await member('林深', 'missing'), b = await member('青禾', 'review')
  await request('/tasks', { goal: '按完全离线标准调研协作框架' })
  const first = await request('/tasks/1/runs', { agentId, requestId: 'first' })
  await waitRun(app, first.id, r => r.status === 'succeeded')
  const team = await request('/tasks/1/team', { ownerAgentId: agentId, revision: 0, participantIds: [] })
  const round = await request('/tasks/1/runs', { agentId, transferId: team.teamChanges[0].id, consultantIds: [a.id,b.id],
    collaborate: true, autonomous: true, requestId: 'round' })
  await waitRun(app, round.id, r => r.status === 'succeeded')
  const [task]: Task[] = await request('/tasks')
  const failed = task.reviews.find(r => r.executor === '林深')!
  const result = await lookup(app, 1)
  assert.match(result.summary, /负责人：北辰.*进行中/)
  assert.match(result.summary, /北辰 正在等 青禾.*收齐.*对照运行依赖/)
  assert.match(result.summary, /林深.*失败/)
  assert.ok(result.runs.some((r: {id:string; status:string}) => r.id === failed.id && r.status === 'failed'))
  assert.deepEqual(result.deliveryIds, [first.id])
  await request(`/runs/${round.id}/stop`, {})
})

test('task_get 按仍有效的安排说明所有前置；撤下不再承诺接续，答复未继续不再催答', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const { agentId } = await prepare(app)
  const lead = await request('/agents', { name: '林深', role: '选型', provider: 'lab', model: 'lead' })
  await request('/tasks', { goal: '整理结论' })
  await request('/tasks/1/children', { goal: '确认边界', ownerAgentId: lead.id })
  const arrange = (step: string, sourceStep: string) => request('/tasks/1/dependencies', {
    step, target: 1, agentId, action: '汇总分歧', inputs: [{ source: 2, kind: 'delivery', sourceStep }], requestId: step,
  })
  await arrange('联合验证', '断网验证')
  await arrange('核实重启', '重启验证')
  const result = await lookup(app, 1)
  assert.match(result.summary, /进行中.*联合验证.*#2.*断网验证.*交付.*北辰.*汇总分歧.*重启验证/s)
  await request('/tasks/1/dependencies', { op: 'pause' })
  const paused = await lookup(app, 1)
  assert.match(paused.summary, /尚未安排/)
  assert.doesNotMatch(paused.summary, /汇总分歧|自动继续/)
  const run = await request('/tasks/2/runs', { agentId: lead.id, collaborate: true, requestId: 'ask' })
  await waitRun(app, run.id, r => r.status === 'succeeded')
  const asked = await lookup(app, 2)
  assert.match(asked.summary, /待答复.*林深/s)
  await request(`/board/${asked.questions[0].id}/answer`, { text: '仅限离线', resume: false })
  const answered = await lookup(app, 2)
  assert.deepEqual(answered.questions, [])
  assert.match(answered.summary, /已答复.*尚未继续/)
  assert.doesNotMatch(answered.summary, /待答复/)
})
