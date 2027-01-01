import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { McpClient } from '@earendil-works/pi-mcp'
import { controlTransport } from '../src/control-mcp.ts'
import { taskTeam } from '../src/team.ts'
import { launch, prepare, waitRun } from './fixture.ts'
import { progress } from './delivery-fixture.ts'
import { feedbackFixture } from './feedback-fixture.ts'
import { execFileSync } from 'node:child_process'

async function conversation(t: TestContext, beforeReply?: () => Promise<void>) {
  const app = await launch(undefined, { beforeReply })
  t.after(app.close)
  await prepare(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const client = new McpClient({ name: 'test', version: '1' })
  t.after(() => client.close())
  const unused = () => { throw Error('意外的工作台操作') }
  await client.connect(await controlTransport({ db, teams: taskTeam(db), actor: 1, kind: 'chat', taskIds: new Set([1]),
    signal: new AbortController().signal, post: (path, data) => app.request(path, data),
    transaction: unused, create: unused, trial: unused, repair: unused, abilities: unused,
    workInfo: { read: unused, brief: unused, search: unused, detail: unused } }, async () => {}))
  return { app, client }
}

test('普通 task_followup 不成为正式意见，也不调起负责人核对', async t => {
  const { app, client } = await conversation(t)
  const { request } = app
  const member = await request('/agents', { name: '青禾', role: '核对', provider: 'lab', model: 'scout' })
  await request('/tasks', { goal: '核对导出说明' })
  await request('/tasks/1/team', { ownerAgentId: 1, revision: 0, participantIds: [] })
  const source = await request('/tasks/1/runs', { agentId: 1, requestId: 'original' })
  await waitRun(app, source.id, r => r.status === 'succeeded')
  const { content: [block] } = await client.callTool('task_followup', { taskId: 1, sourceRunId: source.id,
    agentId: member.id, consultantIds: [], question: '仅解释范围' })
  assert.equal(block.type, 'text')
  const run = await waitRun(app, JSON.parse(block.text).id, r => r.status === 'succeeded')
  assert.equal(run.feedback, undefined)
  const facts = await progress(request, 1, source.id)
  assert.deepEqual(facts.deliveryIds, [source.id])
  assert.equal(facts.latestDeliveryRunId, source.id)
  assert.equal(run.submission, undefined)
  assert.equal((await request('/tasks'))[0].runs.find((r: { id: string }) => r.id === source.id).submission.kind, 'formal')
  assert.deepEqual(run.consultants, [])
  assert.deepEqual((await request('/tasks'))[0].reviews, [])
})

test('同一代码树的答疑不交付，另交说明保留两版，工作台没有切换服务', async t => {
  const { app, original, run, task } = await feedbackFixture(t, true, '核对导出说明', '开发')
  const sourceRunId = original.id
  const answer = await run('ask', { sourceRunId, question: '小人何时会动' })
  assert.equal(answer.submission, undefined)
  assert.match(answer.output, /小人/)
  assert.ok(original.revision)
  assert.equal(answer.revision, original.revision)
  assert.equal((await progress(app.request, 1)).latestDeliveryRunId, original.id)
  const next = await run('again', { sourceRunId, question: '另交范围说明' })
  assert.equal(next.revision, original.revision)
  assert.notEqual(next.submission?.id, original.submission?.id)
  const selected = await progress(app.request, 1, original.id)
  assert.deepEqual(selected.deliveryIds, [next.id, original.id])
  assert.equal(selected.readingRunId, original.id)
  assert.equal(selected.latestDeliveryRunId, next.id)
  const first = await app.request(`/runs/${original.id}/report`)
  assert.equal(first.output, '已写入：全部记录')
  assert.equal((await app.request(`/runs/${next.id}/report`)).output, '范围说明第二版')
  assert.equal(execFileSync('git', ['--git-dir=' + join(app.dir, 'development', first.changes.root), 'show', `${original.revision}:export.txt`],
    { timeout: 5000, encoding: 'utf8' }), '全部记录')
  assert.ok((await task()).runs.every(r => !r.release && !r.runningService))
})

test('并行逆序交回时 task_report 默认与 task_get 同一份，指定另一份仍可读取', async t => {
  const hold = Promise.withResolvers<void>()
  let first = true
  const { app, client } = await conversation(t, async () => {
    if (first) { first = false; await hold.promise }
  })
  const { request } = app
  await request('/tasks', { goal: '核对导出样本' })
  const start = (requestId: string) => request('/tasks/1/runs', { requestId, agentId: 1 })
  const a = await start('a')
  await waitRun(app, a.id, () => !first)
  const b = await start('b')
  try { await waitRun(app, b.id, r => r.status === 'succeeded') } finally { hold.resolve() }
  await waitRun(app, a.id, r => r.status === 'succeeded')
  const report = async (runId?: string) => {
    const { content: [block] } = await client.callTool('task_report', { sourceTaskId: 1, ...(runId && { runId }) })
    assert.equal(block.type, 'text')
    return JSON.parse(block.text)
  }
  assert.equal((await progress(request, 1)).latestDeliveryRunId, a.id)
  assert.equal((await report()).id, a.id)
  assert.equal((await report(b.id)).id, b.id)
})

test('对话验收必须携带所读要求版本，并发改动后重查原交付才可验收', async t => {
  const { app, client } = await conversation(t)
  const { request } = app
  await request('/tasks', { goal: '核对导出样本', criteria: '格式 CSV' })
  const run = await request('/tasks/1/runs', { agentId: 1, requestId: 'first' })
  await waitRun(app, run.id, r => r.status === 'succeeded')
  const selected = { taskId: 1, runId: run.id, revision: null }
  const read = () => progress(request, 1, run.id)
  const before = await read()
  assert.equal(before.versions, '1:0@0,1:1@0')
  assert.equal(before.requirementChecks[1].status, '执行已获得 · 待核对')
  const { decision } = await request('/tasks/1/requirements', { key: '1:1', decision: 0, text: '格式 JSON' })
  await assert.rejects(client.callTool('task_accept', selected), /参数无效/)
  const stale = await client.callTool('task_accept', { ...selected, versions: before.versions })
  assert.ok(stale.isError)
  assert.match(JSON.stringify(stale.content), /现行要求已变化/)
  const next = await request('/tasks/1/runs', { agentId: 1, requestId: 'second' })
  await waitRun(app, next.id, r => r.status === 'succeeded')
  const current = await read()
  assert.equal(current.acceptedRunId, null)
  assert.equal(current.versions, `1:0@0,1:1@${decision}`)
  assert.equal(current.requirementChecks[1].received, false)
  assert.match(current.requirementChecks[1].status, /未确认获得此版要求/)
  assert.equal((await progress(request, 1, next.id)).requirementChecks[1].received, true)
  const result = await client.callTool('task_accept', { ...selected, versions: current.versions })
  assert.ok(!result.isError, JSON.stringify(result.content))
  assert.equal((await read()).acceptedRunId, run.id)
})
