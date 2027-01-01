import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch, calls, waitRun } from './fixture.ts'
import type { Task } from '../src/model.ts'

type App = Awaited<ReturnType<typeof launch>>
async function assign(app: App, project = false) {
  const projectId = project ? (await app.request('/projects', { path: app.project })).id : null
  for (const name of ['统筹', '甲', '乙']) await app.request('/agents', { name, role: '制作', provider: 'lab', model: 'scout' })
  const input = { goal: project ? '无人值守合成' : '恢复回环目标', projectId, agentId: 1, requestId: 'go' }
  const [a, b] = await Promise.all([app.request('/tasks/advance', input), app.request('/tasks/advance', input)])
  assert.deepEqual(a, b)
  await assert.rejects(app.request('/tasks/advance', { ...input, goal: '不同目标' }), /同一请求/)
  assert.equal(a.id, 1)
  return a.runId as string
}

async function until(app: App, check: (task: Task) => boolean, timeout = 15000) {
  const deadline = Date.now() + timeout
  for (;;) {
    const tasks: Task[] = await app.request('/tasks')
    const task = tasks.find(t => t.id === 1)!
    if (check(task)) return task
    if (Date.now() > deadline) throw Error(JSON.stringify(tasks.map(t => t.runs.map(r =>
      [t.id, r.status, r.nextStep, r.error, r.output.slice(-300)]))))
    await delay(80)
  }
}

test('只交代一次，子任务并行调用本地程序，负责人自动返工、采用新交付并联调同一候选', async t => {
  const app = await launch()
  t.after(app.close)
  const root = await assign(app, true)
  const first = await waitRun(app, root, r => r.status === 'succeeded', 40000)
  assert.ok(first.nextStep, '分派结果不能成为最终交付：' + first.output)
  const task = await until(app, t => t.runs.some(r => !!r.overall?.candidateId), 60000)
  const [final] = task.runs
  assert.equal(final.resumedFrom, root)
  assert.equal(final.sessionMode, 'resume')
  assert.equal(final.sessionId, first.sessionId)
  assert.equal(task.runs.length, 2)
  assert.equal(task.acceptedAt, null)
  assert.deepEqual(final.overall?.gaps, [])
  const candidate = task.candidates!.find(c => c.id === final.overall!.candidateId)!
  assert.equal(candidate.tree, final.revision)
  assert.equal(candidate.verification?.code, 0)
  assert.equal(candidate.inputs.length, 2)
  const children = ((await app.request('/tasks')) as Task[]).filter(t => t.parentTaskId === task.id)
  assert.equal(children.flatMap(t => t.runs).length, 3)
  for (const child of children) assert.ok(candidate.inputs.some(i => i.runId === child.runs[0].id))
  assert.equal(existsSync(join(app.project, 'part0')), false)
})

test('负责人分派程序和成员，程序失败重试后再汇合，返工采用并联调指定版本', async t => {
  const app = await launch()
  t.after(app.close)
  const { id: projectId } = await app.request('/projects', { path: app.project })
  for (const name of ['统筹', '甲', '乙']) await app.request('/agents', { name, role: '制作', provider: 'lab', model: 'scout' })
  await app.request('/tasks/advance', { goal: '无人值守合成程序分工，独占调色台', projectId, agentId: 1, requestId: 'machine' })
  const done = await until(app, task => !!task.runs[0].overall?.candidateId, 45000)
  const tasks: Task[] = await app.request('/tasks')
  const runs = tasks.find(task => task.id === 3)!.runs
  assert.deepEqual(runs.map(r => r.status), ['succeeded', 'failed'])
  assert.equal(runs[0].retryOf, runs[1].id)
  for (const run of runs) {
    assert.deepEqual(run.exclusive, ['调色台'])
    assert.deepEqual(run.investment, { account: `project:${projectId}`, urgency: 'unblock',
      reason: '修复漏帧，推迟试色', deferUntil: '2028-01-01T10:00:00Z' })
  }
  assert.equal(done.runs[0].investment?.urgency, 'commitment')
  assert.match(runs[0].output, /核验通过/)
  assert.equal(done.runs.length, 2)
  assert.equal(done.candidates![0].verification?.code, 0)
  assert.ok(done.candidates![0].inputs.some(input => input.runId === runs[0].id))
  assert.deepEqual(done.runs[0].overall?.gaps, [])
})

for (const change of ['transfer', 'move']) {
  test('程序分工撤回后不再重试或交付：' + change, { timeout: 30000 }, async t => {
    const app = await launch()
    t.after(app.close)
    const { id: projectId } = await app.request('/projects', { path: app.project })
    for (const name of ['统筹', '甲', '乙']) await app.request('/agents', { name, role: '制作', provider: 'lab', model: 'scout' })
    await app.request('/tasks/advance', { goal: '无人值守合成程序分工撤回', projectId, agentId: 1, requestId: change })
    await until(app, task => task.runs[0].supervision?.state === 'waiting')
    const child = async () => (await app.request('/tasks') as Task[]).find(t => t.id === 3)!
    const current = await child()
    const run = current.runs[0].id
    await waitRun(app, run, r => r.output.includes('preparing'))
    if (change === 'transfer') await app.request('/tasks/3/team', {
      revision: current.teamChanges.at(-1)!.id, ownerAgentId: null, participantIds: [],
    })
    else await app.request('/tasks/3/project', { fromProjectId: projectId, projectId: null })
    const stopped = await waitRun(app, run, r => r.status !== 'running')
    assert.equal(stopped.status, 'stopped')
    assert.ok(!stopped.deliveryCommit)
    assert.equal((await child()).runs.length, 1)
    const done = await until(app, task => task.runs.length >= 2)
    assert.match(done.runs.at(-1)!.supervision!.detail, /#3 未交付/)
  })
}

test('负责人已离开工位，服务在子任务快照落盘后退出，重启接原树完成联调', async t => {
  const pendingSnapshots = new Set(['draft', 'B'])
  const app = await launch(undefined, { async beforeReply() {
    const last = JSON.parse(readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n').at(-1)!)
    const result = last.messages.at(-1)
    if (result.role !== 'tool') return
    pendingSnapshots.delete(result.content)
    if (result.content === 'draft') await delay(6500)
  } })
  t.after(app.close)
  const root = await assign(app, true)
  await until(app, task => pendingSnapshots.size === 0 && task.runs[0].supervision?.state === 'waiting')
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const done = await until(next, task => !!task.runs[0].overall?.candidateId, 45000)
  assert.equal(done.runs.length, 2)
  assert.equal(done.runs[0].resumedFrom, root)
  assert.deepEqual(done.runs[0].overall?.gaps, [])
  const tasks: Task[] = await next.request('/tasks')
  const [revision, resumed, original] = tasks.find(t => t.id === 2)!.runs
  assert.equal(original.status, 'interrupted')
  assert.equal(resumed.retryOf, original.id)
  assert.equal(resumed.revision, original.revision)
  assert.equal(resumed.output, 'draft')
  assert.equal(revision.output, 'final')
  assert.equal(tasks.find(t => t.id === 3)!.runs[0].output, 'B')
  const events = (await next.request('/runs/' + resumed.id + '/report')).events
  assert.ok(!events.some((e: { tool: string }) => e.tool === 'bash'))
})

test('单个子任务待决不拖停其余工作，不代答；一次补查仍无依据则保留缺口', async t => {
  const app = await launch()
  t.after(app.close)
  for (const name of ['统筹', '甲', '乙']) await app.request('/agents', { name, role: '调查', provider: 'lab', model: 'scout' })
  await app.request('/tasks/advance', { goal: '无人值守合成受阻分支', agentId: 1, requestId: 'blocked' })
  const task = await until(app, t => t.runs[0].supervision?.state === 'blocked')
  assert.equal(task.runs.length, 3)
  assert.match(task.runs[2].supervision!.detail, /交付 1 份.*#2 待答复/)
  assert.ok(task.runs[0].overall?.gaps.length)
  const tasks: Task[] = await app.request('/tasks')
  assert.equal(tasks.find(t => t.id === 2)!.board.find(e => e.kind === 'question')!.answer, null)
  assert.equal(tasks.find(t => t.id === 3)!.runs[0].output, '已核实可用')
  assert.equal(task.acceptedAt, null)
  assert.ok(calls(app.dir).some(c => c.input.includes('questionId') && c.input.includes('不代答')))
})

test('服务退出后从已确认收到的自主请求继续一次，不重复发送原目标', async t => {
  let replies = 0
  const app = await launch(undefined, { beforeReply: async () => { if (++replies === 2) await delay(3500) } })
  t.after(app.close)
  const root = await assign(app)
  await until(app, t => t.runs[0].promptDeliveryState === 'received' && replies === 2)
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const task = await until(next, t => t.runs[0].status === 'succeeded')
  assert.equal(task.runs[1].status, 'interrupted')
  assert.equal(task.board.filter(e => e.text === '已保存第一步').length, 1)
  assert.equal(task.runs[0].retryOf, root)
  assert.equal(task.runs[0].output, '已继续')
  assert.match(calls(next.dir).at(-1)!.input, /接续执行/)
  await next.close()
  const last = await launch(next.dir)
  t.after(last.close)
  assert.equal((await last.request('/tasks'))[0].runs.length, 2)
})
