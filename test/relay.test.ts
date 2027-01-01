import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout } from 'node:timers/promises'
import { calls, launch, waitRun } from './fixture.ts'
import { sameProvider } from './work-provider.ts'
import { cancellationTarget } from '../src/task-state.ts'
import type { Task } from '../src/model.ts'

type App = Awaited<ReturnType<typeof launch>>

async function start(app: App, goal: string, slow = false) {
  const member = (name: string, model: string) => app.request('/agents', { name, role: '选型', provider: 'lab', model })
  const owner = await member('北辰', 'lead')
  const a = await member('林深', 'scout')
  const b = await member('青禾', slow ? 'review' : 'scout')
  const other = await member('小满', 'scout')
  await app.request('/tasks', { goal })
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: owner.id, participantIds: [other.id] })
  const body = { agentId: owner.id, consultantIds: [a.id, b.id], transferId: team.teamChanges[0].id,
    collaborate: true, autonomous: true, requestId: 'advance' }
  const { id } = await app.request('/tasks/1/runs', body)
  await waitRun(app, id, r => r.status === 'succeeded')
  return { id, body, a, b, other }
}

async function until(app: App, match: (task: Task) => boolean) {
  const deadline = Date.now() + 20000
  while (true) {
    const [task] = await app.request('/tasks')
    if (match(task)) return task as Task
    if (Date.now() > deadline) throw Error(JSON.stringify(task))
    await setTimeout(50)
  }
}

test('一次授权后并行分工，回报只唤醒原负责人，中间执行不能验收', async t => {
  const app = await launch()
  t.after(app.close)
  const { id, body, a, b, other } = await start(app, '按完全离线标准调研协作框架')
  const [first]: Task[] = await app.request('/desk').then(d => d.tasks)
  assert.ok(first.runs[0].nextStep)
  assert.equal(first.runs[0].status, 'succeeded')
  assert.equal(first.reviews.length, 2)
  assert.ok(first.reviews.every(r => r.parentRunId === id && r.assignment && r.status === 'running'))
  assert.equal((await app.request('/tasks/1/runs', body)).id, id)
  await app.request('/tasks/1/board', { requestId: 'note', kind: 'decision', text: '不含托管服务' })
  const end = await until(app, task => task.runs.length > 1 && task.runs[0].status === 'succeeded')
  assert.deepEqual(end.participantIds, [other.id, a.id])
  assert.equal(end.runs.length, 2)
  assert.equal(end.runs[0].resumedFrom, id)
  assert.equal(end.runs[0].sessionId, end.runs[1].sessionId)
  assert.equal(new Set([end.runs[0], ...end.reviews].map(r => r.sessionId)).size, 3)
  assert.match(JSON.stringify(calls(app.dir).at(-1)!.messages), /dispatch_team/)
  for (const child of calls(app.dir).slice(1, 3)) assert.doesNotMatch(JSON.stringify(child.messages), /dispatch_team/)
  assert.equal(end.board.filter(e => e.agentId === b.id).length, 1)
  assert.match(end.runs[0].output, /LangGraph/)
  assert.match(calls(app.dir).at(-1)!.input, /不含托管服务/)
  assert.match(calls(app.dir).at(-1)!.input, /断网启动/)
  assert.deepEqual(calls(app.dir).map(c => c.model), ['lead', 'scout', 'scout', 'lead'])
  await assert.rejects(app.request('/tasks/1/accept', { runId: id }))
  await assert.rejects(app.request('/tasks/1/runs', { requestId: 'more', question: '补充', sourceRunId: id, agentId: a.id }))
  await app.request('/tasks/1/accept', { runId: end.runs[0].id })
})

test('分歧触发定向回信，只给原负责人；需要人工取舍时跨重启按答复继续', async t => {
  const gate = Promise.withResolvers<void>()
  t.after(() => gate.resolve())
  const launchWorkbench = await sameProvider(t, { async beforeReply() {
    if (calls(app.dir).at(-1)?.model === 'scout') await gate.promise
  } })
  const app = await launchWorkbench()
  const { id, a, b, body } = await start(app, '调研本地协作框架')
  await t.waitFor(() => assert.equal(calls(app.dir).filter(c => c.model === 'scout').length, 2), { timeout: 10000 })
  await app.request('/agents/' + a.id, { name: '新名字', role: '新职责', provider: 'lab', model: 'review' })
  await app.request('/tasks/1/project', { projectId: (await app.request('/projects', { path: app.project })).id })
  gate.resolve()
  const task = await until(app, task => task.board.some(e => e.kind === 'question'))
  assert.equal(task.runs.length, 3)
  assert.deepEqual(task.reviews.map(r => [r.agentId, r.executor]).sort(), [[a.id, '林深'], [b.id, '青禾']])
  assert.ok(task.reviews.every(r => r.status === 'failed' && r.promptDeliveryState === 'received'))
  const [asking, follow] = task.runs
  assert.equal(follow.resumedFrom, id)
  assert.notEqual(follow.sessionId, task.runs[2].sessionId)
  const reconsider = calls(app.dir).find(c => c.input.includes('本轮回报：'))!
  assert.match(reconsider.input, /请按现行要求核对旧回报/)
  assert.doesNotMatch(JSON.stringify(reconsider.messages), /按计划继续：对照运行依赖与恢复依据/)
  assert.equal(asking.resumedFrom, follow.id)
  assert.equal(task.consultations.length, 1)
  assert.equal(task.consultations[0].runId, follow.id)
  const [mail] = await app.request('/mail')
  assert.equal(mail.toName, '林深')
  assert.equal(mail.model, 'scout')
  assert.equal(mail.agentId, a.id)
  assert.equal(mail.fromId, body.agentId)
  assert.equal(mail.status, 'succeeded')
  assert.ok(!JSON.stringify(task).includes(mail.question))
  assert.ok(!JSON.stringify(task).includes(mail.answer))
  assert.ok(calls(app.dir).at(-1)!.input.includes(mail.answer))
  assert.ok(!calls(app.dir).at(-2)!.input.includes('工作目标'))
  const entry = task.board.find(e => e.kind === 'question')!
  const path = '/board/' + entry.id + '/answer'
  const text = '允许一次下载'
  await app.request(path, { text, resume: false })
  await app.close()
  const next = await launchWorkbench()
  assert.equal(calls(next.dir).length, 6)
  const resume = () => next.request(path, { text, resume: true })
  const [one, two] = await Promise.all([resume(), resume()])
  assert.equal(one.id, two.id)
  const final = await waitRun(next, one.id, r => r.status === 'succeeded')
  assert.ok(final.output.includes(text))
  assert.equal(final.cwd, null)
  assert.equal(final.autonomous, true)
  assert.equal(final.sessionFrom, asking.id)
  assert.equal(new Set([final, follow, asking].map(r => r.sessionId)).size, 1)
  assert.notEqual(final.sessionId, task.runs[2].sessionId)
  assert.notEqual(final.sessionId, mail.sessionId)
  assert.match(JSON.stringify(calls(next.dir).at(-1)!.messages), /首次下载可能依赖外网/)
  const requests = calls(next.dir)
  assert.equal(requests.length, 7)
  assert.deepEqual(requests.filter(c => JSON.stringify(c.messages).includes(mail.answer)).map(c => c.model), ['lead', 'lead'])
})

test('在定向咨询期间接回，旧回信不能唤醒，未参与本轮的同事不接收工作', async t => {
  const app = await launch()
  t.after(app.close)
  const { other } = await start(app, '调研本地协作框架')
  const pending = await until(app, task => task.consultations.some(m => m.status === 'running'))
  const [origin] = pending.runs
  assert.equal(origin.status, 'succeeded')
  assert.equal(pending.consultations[0].runId, origin.id)
  assert.notEqual(pending.consultations[0].agentId, other.id)
  await app.request('/tasks/1/team', { revision: pending.teamChanges.at(-1)!.id,
    ownerAgentId: null, participantIds: pending.participantIds })
  const cancelled = await until(app, task => task.consultations[0].status === 'stopped')
  assert.equal(cancelled.runs[0].status, 'stopped')
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const [task] = await next.request('/tasks')
  assert.equal(task.runs.length, 2)
  assert.equal(task.owner, '我')
})

for (const action of ['接回', '停止', '取消工作', '重启']) {
  test(action + '时已有一份报告，另一份尚未返回', async t => {
    const app = await launch()
    t.after(app.close)
    const { id } = await start(app, '按完全离线标准调研协作框架', true)
    const partial = await until(app, task => task.reviews.some(r => r.status === 'succeeded'))
    assert.equal(partial.runs.length, 1)
    assert.equal(calls(app.dir).length, 3)
    if (action === '重启') {
      await app.close()
      const next = await launch(app.dir)
      t.after(next.close)
      const end = await until(next, task => task.runs.length === 2 && task.runs[0].status === 'succeeded')
      assert.equal(end.runs[0].resumedFrom, id)
      assert.ok(end.reviews.some(r => r.status === 'interrupted'))
      assert.match(calls(next.dir).at(-1)!.input, /interrupted/)
      assert.equal(calls(next.dir).length, 4)
      return
    }
    if (action === '接回') await app.request('/tasks/1/team', {
      revision: partial.teamChanges.at(-1)!.id, ownerAgentId: null, participantIds: partial.participantIds,
    })
    else if (action === '取消工作') await app.request('/tasks/1/cancel', cancellationTarget(partial))
    else assert.equal((await app.request('/runs/' + id + '/stop', {})).requested, true)
    const end = await until(app, task => task.reviews.every(r => r.status !== 'running'))
    assert.equal(end.runs.length, 1)
    assert.equal(end.runs[0].status, 'stopped')
    assert.equal(end.reviews.filter(r => r.status === 'stopped').length, 1)
    assert.equal(calls(app.dir).length, 3)
  })
}
