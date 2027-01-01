import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Mail } from '../src/mail.ts'
import { calls, launch, prepare, waitRun } from './fixture.ts'

type App = Awaited<ReturnType<typeof launch>>
async function ask(app: App, question: string, replyTo?: number) {
  const { id } = await app.request('/mail', { agentId: 1, question, replyTo, requestId: crypto.randomUUID() })
  await app.request(`/mail/${id}/wake`, {})
  for (let i = 0; i < 400; i++) {
    const mail = (await app.request('/mail') as Mail[]).find(m => m.id === id)!
    if (mail.status === 'succeeded') return mail
    assert.equal(mail.status, 'running', mail.error ?? '')
    await delay(50)
  }
  throw Error('等待回环回信超时')
}

test('原对话保留旧目标；重启后按编号查到现行目标和新负责人，不启动、转交或公开私聊', async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId, agentId } = await prepare(app)
  const next = await app.request('/agents', { name: '青禾', role: '交付', provider: 'lab', model: 'scout' })
  await app.request('/tasks', { goal: '导出全部', projectId })
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const first = await ask(app, '工作 #1 导出全部，私下讨论样本')
  await app.request('/tasks/1/requirements', { key: '1:0', decision: 0, text: '只导出筛选结果' })
  await app.request('/tasks/1/team', { revision: team.teamChanges[0].id, ownerAgentId: next.id, participantIds: [] })
  await app.close()
  const restarted = await launch(app.dir)
  t.after(restarted.close)
  const before = await restarted.request('/tasks')
  const reply = await ask(restarted, '核对现行工作 task_get 1', first.id)
  assert.match(JSON.stringify(calls(app.dir).at(-1)!.messages), /导出全部，私下讨论样本/)
  assert.match(reply.answer!, /工作 #1 · 只导出筛选结果/)
  assert.match(reply.answer!, /负责人：青禾/)
  assert.doesNotMatch(reply.answer!, /导出全部|私下讨论样本/)
  assert.deepEqual(await restarted.request('/tasks'), before)
  assert.deepEqual(before[0].runs, [])
  assert.doesNotMatch(JSON.stringify(before[0].board), /私下讨论样本/)
})

test('独立工作从原交办分支核对现行要求，原文与变更依据单列，不带黑板或其他工作', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const card = await ask(app, '只建档比较离线方案')
  await app.request(`/mail/${card.id}/handoff`, { agentId, action: 'record', revision: card.handoff!.revision })
  await app.request('/tasks', { goal: '其他工作' })
  await app.request('/tasks/1/board', { kind: 'note', text: '内部备注', requestId: 'note' })
  await app.request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const goal = await app.request('/tasks/1/requirements', { key: '1:0', decision: 0, text: '只分析冷启动' })
  const canceled = await app.request('/tasks/1/requirements', { key: '1:1', decision: 0, text: '' })
  const before = await app.request('/tasks')
  const reply = await ask(app, '核对现行工作 read_work_brief 1', card.id)
  const brief = JSON.parse(reply.answer!)
  assert.equal(brief.goal, '只分析冷启动')
  assert.equal(brief.owner, '北辰')
  assert.equal(brief.criteria, '')
  assert.equal(brief.context, '内网部署')
  assert.deepEqual(brief.original, { goal: '比较离线方案', criteria: '列出启动条件与恢复差异' })
  assert.deepEqual(brief.changes.map(({ key, decision }: { key: string; decision: number }) => [key, decision]),
    [['1:0', goal.decision], ['1:1', canceled.decision]])
  assert.doesNotMatch(reply.answer!, /内部备注|其他工作/)
  assert.deepEqual(await app.request('/tasks'), before)
})

test('原对话只查到子任务选用的变更及决定出处，不套用父目标或未选要求', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const { agentId } = await prepare(app)
  await request('/agents', { name: '青禾', role: '调查', provider: 'lab', model: 'scout' })
  await request('/tasks', { goal: '分解演练：对比两地样本分步记录', context: `样本=${crypto.randomUUID()}`,
    criteria: '只调查\n分别列出来源\n甲区专有数据' })
  const team = await request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const run = await request('/tasks/1/runs', { agentId, transferId: team.teamChanges[0].id, requestId: 'plan', collaborate: true })
  await waitRun(app, run.id, r => r.status === 'succeeded')
  const { id } = await request('/tasks/1/children', { goal: '独立校对', criteria: '检查字词' })
  assert.equal(id, 3)
  const first = await ask(app, '比较工作 #2 和 #3 的要求')
  const change = (key: string, text: string) => request('/tasks/1/requirements', { key, decision: 0, text })
  await change('1:0', '父目标变更')
  const shared = await change('1:2', '列出样本编号')
  await change('1:3', '未选要求变更')
  const selected = await ask(app, '核对现行工作 task_get 2', first.id)
  const task = JSON.parse(JSON.parse(selected.answer!).content[0].text)
  assert.equal(task.goal, '仅建档分区')
  assert.equal(task.owner, '青禾')
  assert.match(task.criteria, /列出样本编号/)
  assert.doesNotMatch(selected.answer!, /父目标变更|未选要求变更|分别列出来源/)
  assert.deepEqual(task.requirementChanges, [{ sourceId: 1, key: '1:2', decision: shared.decision }])
  const other = await ask(app, '核对现行工作 read_work_brief 3', first.id)
  const brief = JSON.parse(other.answer!)
  assert.equal(brief.goal, '独立校对')
  assert.equal(brief.owner, '我')
  assert.equal(brief.criteria, '检查字词')
  assert.deepEqual(brief.changes, [])
  assert.doesNotMatch(other.answer!, /父目标变更|未选要求变更|列出样本编号/)
})

test('对话按新目标或建档标题查找，只返回现行标题和负责人', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  await app.request('/tasks', { goal: '导出全部', context: '不在检索结果内' })
  await app.request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  await app.request('/tasks/1/requirements', { key: '1:0', decision: 0, text: '只导出筛选结果' })
  await app.request('/tasks', { goal: '无关工作' })
  for (const keyword of ['筛选结果', '导出全部']) {
    const reply = await ask(app, `核对现行工作 task_search ${keyword}`)
    assert.deepEqual(reply.work?.ids, [1])
    const [hit] = JSON.parse(JSON.parse(reply.answer!).content[0].text)
    assert.equal(hit.goal, '只导出筛选结果')
    assert.equal(hit.owner, '北辰')
    assert.doesNotMatch(reply.answer!, /不在检索结果内|无关工作|导出全部/)
  }
})
