import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { calls, launch, serve, temporaryRoot, waitRun } from './fixture.ts'
import { simulator } from './provider.ts'
import type { Task } from '../src/model.ts'

const capacity = (n: number) => new URL(`data:text/javascript,process.env.SWITCHBOARD_SLOTS='${n}'`)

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
