import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { calls, launch, serve, temporaryRoot, waitRun } from './fixture.ts'
import { simulator } from './provider.ts'
import type { Task } from '../src/model.ts'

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
