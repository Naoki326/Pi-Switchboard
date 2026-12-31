import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Crew, Desk, Task } from '../src/model.ts'
import { calls, launch, waitRun } from './fixture.ts'

async function setup(app: Awaited<ReturnType<typeof launch>>) {
  const add = (name: string, model: string) => app.request('/agents', { name, role: '协作成员', provider: 'lab', model })
  const director = await add('林序', 'lead')
  const engineer = await add('开发工程师', 'scout')
  const editor = await add('苏简', 'scout')
  const crew: Crew = await app.request('/crews', {
    name: '剧本组', leadId: director.id, habit: '只核对本次修订',
    members: [{ agentId: director.id, duty: '按场编排' }, { agentId: editor.id, duty: '独立核对角色可见信息' }],
  })
  return { crew, director, editor, engineer, selection: { crewId: crew.id, crewRevision: crew.revision, agentId: director.id } }
}

test('交办团队进入实际请求与复核；改组不改变答复接续、后续委派和子任务', { timeout: 60000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { crew, director, editor, engineer, selection } = await setup(app)
  const input = { ...selection, requestId: 'first', independent: true, projectId: null, goal: '核对本场的叙事顺序' }
  const { id, runId } = await app.request('/tasks/advance', input)
  const first = await waitRun(app, runId, run => run.status === 'succeeded')
  assert.deepEqual(first.consultants.map(a => a.id), [editor.id])
  let task: Task = (await app.request('/desk')).tasks[0]
  for (let i = 0; i < 150 && !task.board.some(b => b.kind === 'question'); i++) {
    await delay(80)
    task = (await app.request('/desk')).tasks[0]
  }
  assert.ok(task.board.some(b => b.kind === 'question'))
  assert.equal(task.ownerAgentId, director.id)
  assert.equal(task.reviews[0].agentId, editor.id)
  assert.deepEqual(task.crew, crew)
  const requests = calls(app.dir)
  assert.match(requests[0].input, /独立核对角色可见信息/)
  assert.match(requests[1].input, /只核对本次修订/)
  assert.doesNotMatch(requests[0].input, /开发工程师/)
  await app.request('/crews/' + crew.id, { ...crew, name: '开发组', habit: '浏览器复验',
    members: [crew.members[0], { agentId: engineer.id, duty: '实现' }] })
  assert.deepEqual(await app.request('/tasks/advance', input), { id, runId })
  await assert.rejects(app.request('/tasks/advance', { ...input, requestId: 'stale' }), /团队/)
  assert.equal((await app.request('/tasks')).length, 1)
  const question = task.board.find(b => b.kind === 'question')!
  const reply = await app.request(`/board/${question.id}/answer`, { text: '只考虑本场', resume: true })
  const continued = await waitRun(app, reply.id, r => r.status === 'succeeded')
  assert.deepEqual(continued.consultants.map(a => a.id), [editor.id])
  const child = await app.request(`/tasks/${id}/children`, { goal: '逐句校对', ownerAgentId: editor.id })
  const { id: next } = await app.request(`/tasks/${child.id}/runs`, { requestId: 'child', agentId: editor.id })
  const delegated = await waitRun(app, next, r => r.status === 'succeeded')
  assert.deepEqual(delegated.consultants.map(a => a.id), [director.id])
  assert.match(calls(app.dir).at(-1)!.input, /只核对本次修订/)
  assert.deepEqual((await app.request('/desk')).tasks[0].crew, crew)
})

test('组外负责人接手后能核对组内成员的修订，不会启动其他组外成员', { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { engineer, editor, selection } = await setup(app)
  await app.request('/agents', { name: '未参与的成员', role: '发展规划', provider: 'lab', model: 'scout' })
  const { id } = await app.request('/tasks', { goal: '核对导出说明', ...selection })
  const run = async (requestId: string, input = {}) => {
    const result = await app.request(`/tasks/${id}/runs`, { agentId: editor.id, requestId, ...input })
    return waitRun(app, result.id, r => r.status === 'succeeded')
  }
  const original = await run('initial')
  const team = await app.request(`/tasks/${id}/team`, { revision: 0, ownerAgentId: engineer.id, participantIds: [] })
  const updated = await run('revise', { sourceRunId: original.id, question: '修订说明并补上条件',
    review: { ownerChangeId: team.teamChanges[0].id, projectId: null, revision: original.revision } })
  assert.equal(updated.feedback?.checked, '已逐句核对状态条件')
  assert.deepEqual(updated.consultants.map(a => a.id), [selection.agentId, engineer.id])
})

test('项目常用独立保存；临时改选、旧工作和成员离职均不改写原交办', { timeout: 60000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { crew, director, engineer, editor, selection } = await setup(app)
  const game = await app.request('/projects', { path: app.project })
  const software = await app.request('/projects', { path: app.second })
  const code = await app.request('/crews', { name: '代码组', leadId: engineer.id, members: [{ agentId: engineer.id, duty: '测试' }], habit: '' })
  await app.request(`/projects/${game.id}/default-crew`, { crewId: crew.id })
  await app.request(`/projects/${software.id}/default-crew`, { crewId: code.id })
  await app.request('/tasks', { goal: '修正播放顺序', projectId: game.id, crewId: code.id, crewRevision: code.revision, agentId: engineer.id })
  await app.request('/tasks', { goal: '修改对白', projectId: game.id, ...selection })
  await app.request('/tasks', { goal: '不指定团队', projectId: game.id })
  const { id } = await app.request('/tasks', { goal: '检查对白', ...selection, independent: true, projectId: null })
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const desk: Desk = await next.request('/desk')
  assert.deepEqual(desk.projects.map(p => [p.id, p.defaultCrewId]), [[software.id, code.id], [game.id, crew.id]])
  assert.deepEqual(desk.tasks.map(t => t.crew?.name), ['剧本组', undefined, '剧本组', '代码组'])
  await next.request(`/agents/${editor.id}/delete`, {})
  await assert.rejects(next.request('/tasks', { goal: '旧名单', ...selection }), /成员/)
  const run = await next.request(`/tasks/${id}/runs`, { agentId: director.id, requestId: 'alone' })
  assert.deepEqual((await waitRun(next, run.id, r => r.status === 'succeeded')).consultants, [])
  assert.doesNotMatch(calls(next.dir)[0].input, /独立核对角色可见信息|开发工程师/)
})
