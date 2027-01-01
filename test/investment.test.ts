import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { calls, launch, serve, temporaryRoot, waitRun } from './fixture.ts'
import { simulator } from './provider.ts'
import type { Task } from '../src/model.ts'

const capacity = (n: number, models = 8) => new URL(`data:text/javascript,process.env.SWITCHBOARD_SLOTS='${n}';process.env.SWITCHBOARD_MODEL_LIMIT='${models}'`)

async function until<T>(read: () => Promise<T | undefined>) {
  for (let i = 0; i < 300; i++) {
    const result = await read()
    if (result) return result
    await delay(30)
  }
  throw Error('未等到工作台接续')
}

test('同一出口满时工作和咨询显示排队；首封私信先到，承诺不被持续咨询挤掉', async t => {
  const release = Promise.withResolvers<void>()
  const app = await launch(undefined, { preload: capacity(4, 1), beforeReply: () => release.promise })
  t.after(async () => { release.resolve(); await app.close() })
  const { request } = app
  const { id: agentId } = await request('/agents', { name: '甲', role: '调查', provider: 'lab', model: 'scout' })
  const start = async (goal: string, priority = '普通') => {
    const { id } = await request('/tasks', { goal, priority })
    return (await request(`/tasks/${id}/runs`, { agentId, requestId: goal })).id
  }
  const waiting = (kind: string, id: string) => until(async () =>
    (await request(`/usage/${kind}/${id}`)).requests.find((r: { state: string }) => r.state === 'waiting'))
  await start('卡住来源')
  await until(async () => calls(app.dir).length)
  await waiting('run', await start('后台制作', '低'))
  const promise = await start('未结承诺')
  await waiting('run', promise)
  for (const question of ['私信甲', '私信乙', '私信丙']) {
    const { id } = await request('/mail', { requestId: question, agentId, question })
    await request(`/mail/${id}/wake`, {})
    await waiting('mail', id)
  }
  const [task] = (await request('/desk')).tasks
  assert.equal(task.runs[0].modelQueued, true)
  assert.equal(task.runs[0].slot.queued, false)
  assert.equal((await request('/mail')).filter((m: { modelQueued: boolean }) => m.modelQueued).length, 3)
  assert.equal(calls(app.dir).length, 1)
  release.resolve()
  await until(async () => calls(app.dir).length === 6)
  await waitRun(app, promise, r => r.status === 'succeeded')
  const order = calls(app.dir).map(call => call.input.match(/卡住来源|后台制作|未结承诺|私信[甲乙丙]/)?.[0])
  assert.deepEqual(order.slice(0, 3), ['卡住来源', '私信甲', '未结承诺'])
  assert.ok(order.includes('后台制作'))
})

test('独占工程正在编辑，解阻不抢占；另一个设备可借闲，停止排队不会触发执行', async t => {
  const gate = Promise.withResolvers<void>()
  let count = 0
  const app = await launch(undefined, { preload: capacity(2), async beforeReply() {
    if (++count === 1) await gate.promise
  } })
  t.after(async () => { gate.resolve(); await app.close() })
  const { request } = app
  const { id: agentId } = await request('/agents', { name: '甲', role: '制作', provider: 'lab', model: 'scout' })
  const start = async (goal: string, exclusive: string[], priority = '普通') => {
    const { id } = await request('/tasks', { goal, priority })
    return (await request(`/tasks/${id}/runs`, { requestId: goal, agentId, exclusive })).id
  }
  const edit = await start('剪辑', ['工程甲', '设备甲'])
  await until(async () => count)
  const urgent = await start('紧急修复', ['工程甲'], '高')
  const discard = await start('准备撤销', ['设备甲'])
  const record = await start('录音', ['设备乙'])
  await waitRun(app, record, r => r.status === 'succeeded')
  const runs = (await request('/desk')).tasks.flatMap((t: Task) => t.runs) as Task['runs']
  assert.equal(runs.find(r => r.id === edit)?.slot?.queued, false)
  assert.equal(runs.find(r => r.id === urgent)?.slot?.queued, true)
  assert.equal(runs.find(r => r.id === discard)?.slot?.queued, true)
  assert.deepEqual(runs.find(r => r.id === edit)?.exclusive, ['工程甲', '设备甲'])
  await assert.rejects(request('/tasks/1/runs', { requestId: '剪辑', agentId, exclusive: ['设备乙'] }))
  await request(`/runs/${discard}/stop`, {})
  assert.equal(calls(app.dir).length, 2)
  gate.resolve()
  await waitRun(app, urgent, r => r.status === 'succeeded')
  assert.equal(calls(app.dir).length, 3)
  assert.ok(calls(app.dir)[2].input.includes('紧急修复'))
})

test('负责人退出唯一工位后，调查提升为独立关联工作仍归原承诺', async t => {
  const app = await launch(undefined, { preload: capacity(1) })
  t.after(app.close)
  for (const name of ['林深', '甲', '乙']) await app.request('/agents', { name, provider: 'lab', model: 'scout', role: '调研' })
  const sample = crypto.randomUUID()
  const investment = { account: '动画', urgency: 'commitment', reason: '交回整集' }
  const root = await app.request('/tasks', { goal: '主片', investment })
  const { id } = await app.request(`/tasks/${root.id}/children`, { goal: '分解演练：对比两地样本关联提升演练，独占校片机', criteria: `样本=${sample}` })
  await app.request(`/tasks/${id}/team`, { revision: 0, ownerAgentId: 1, participantIds: [] })
  const [task] = await app.request('/tasks')
  await app.request(`/tasks/${id}/runs`, { requestId: 'lead', agentId: 1, transferId: task.teamChanges[0].id, consultantIds: [2, 3] })
  const promoted = await until(async () => (await app.request('/tasks') as Task[]).find(t => t.goal === '继续调查样本遗漏' && t.runs.length))
  assert.equal(promoted.parentTaskId, null)
  const report = await waitRun(app, promoted.runs[0].id, r => r.status === 'succeeded')
  assert.ok(report.output.includes(sample))
  assert.deepEqual(report.investment, investment)
  const tasks: Task[] = await app.request('/tasks')
  const reports = tasks.flatMap(t => [...t.reviews, ...t.runs])
  assert.ok(reports.some(r => r.resumedFrom))
  assert.deepEqual(reports.find(r => r.parentRunId)?.exclusive, ['校片机'])
  assert.equal(report.exclusive, undefined)
  for (const r of reports) assert.deepEqual(r.investment, investment)
})

for (const split of [false, true]) test(`一工位，动画${split ? '拆成四项独立工作' : '只建一项'}不挤掉研究`, async t => {
  const release = Promise.withResolvers<void>()
  const received = Promise.withResolvers<void>()
  const app = await launch(undefined, { preload: capacity(1), beforeReply() {
    received.resolve()
    return release.promise
  } })
  t.after(async () => { release.resolve(); await app.close() })
  const { request } = app
  const animation = await request('/projects', { name: '动画' })
  const research = await request('/projects', { name: '研究' })
  const { id: agentId } = await request('/agents', { name: '甲', role: '调查', provider: 'lab', model: 'scout' })
  const start = async (goal: string, projectId?: number, reuse?: number) => {
    const id = reuse ?? (await request('/tasks', { goal, projectId })).id
    const run = await request(`/tasks/${id}/runs`, { agentId, requestId: goal })
    return { id, run: run.id }
  }
  await start('占满工位')
  await received.promise
  const first = await start('动画甲', animation.id)
  for (const part of ['乙', '丙', '丁']) await start('动画' + part, animation.id, split ? undefined : first.id)
  const last = await start('研究甲', research.id)
  const [pending] = await request('/tasks')
  assert.equal(pending.runs[0].slot.queued, true)
  assert.equal(calls(app.dir).length, 1)
  release.resolve()
  await waitRun(app, last.run, r => r.status === 'succeeded')
  const arrived = calls(app.dir).map(call => call.input.match(/占满工位|动画[甲乙丙丁]|研究甲/)?.[0])
  assert.deepEqual(arrived.slice(0, 3), ['占满工位', '动画甲', '研究甲'])
  const tasks: Task[] = await request('/tasks')
  const runs = tasks.filter(t => t.projectId === animation.id).flatMap(t => t.runs)
  assert.equal(runs.length, 4)
  assert.deepEqual([...new Set(runs.map(r => r.investment?.account))], [`project:${animation.id}`])
})

test('拆出的承诺、接手人和独立咨询在两次重开后仍能从工作台和用量查到同一投入', async t => {
  const dir = temporaryRoot('investment-')
  const lab = await simulator(dir)
  t.after(lab.close)
  const open = () => serve(dir, lab.agentDir, true)
  let app = await open()
  t.after(() => app.close())
  const investment = { account: '连载动画', urgency: 'unblock', reason: '修复漏帧，推迟贴图试验', deferUntil: '2028-01-01T01:00:00Z' }
  for (const name of ['甲', '乙']) await app.request('/agents', { name, role: '调研', provider: 'lab', model: 'scout' })
  const root = await app.request('/tasks', { goal: '动画', investment })
  const child = await app.request(`/tasks/${root.id}/children`, { goal: '逐帧检查', ownerAgentId: 1 })
  const path = `/tasks/${child.id}`
  const first = await app.request(`${path}/runs`, { requestId: 'first', agentId: 1 })
  await waitRun(app, first.id, r => r.status === 'succeeded')
  const [before] = await app.request('/tasks')
  await app.request(`${path}/team`, { revision: before.teamChanges.at(-1).id, ownerAgentId: 2, participantIds: [] })
  const next = await app.request(`${path}/runs`, { requestId: 'after', agentId: 2 })
  await waitRun(app, next.id, r => r.status === 'succeeded')
  const letter = await app.request('/mail', { requestId: 'note', agentId: 1, question: '请解释抽样方法' })
  for (let i = 0; i < 2; i++) {
    await app.close()
    app = await open()
    const [task] = (await app.request('/desk')).tasks
    assert.deepEqual(task.runs.map((r: { investment: unknown }) => r.investment), [investment, investment])
    assert.deepEqual((await app.request(`/usage/run/${next.id}`)).investment, investment)
    const [mail] = await app.request('/mail')
    assert.equal(mail.investment.urgency, 'interactive')
    assert.notEqual(mail.investment.account, investment.account)
    assert.deepEqual((await app.request(`/usage/mail/${letter.id}`)).investment, mail.investment)
  }
})
