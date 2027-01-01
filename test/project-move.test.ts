import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import { historyFixture } from './version-fixture.ts'

const probe = { preload: new URL('./observe-workspace.ts', import.meta.url) }

test('跨项目移动已验收、归档的工作，不改历史或已派生的起点；新项目不继承原代码', async t => {
  const app = await launch(undefined, probe)
  t.after(app.close)
  const { request } = app
  const { projectId, agentId, taskId, selected, latest } = await historyFixture(app)
  const { id: other } = await request('/projects', { path: app.second })
  const { id: child } = await request('/tasks', { projectId, goal: '接着改', startFrom: selected })
  const task = async (id: number) => (await request('/tasks')).find((t: {id: number}) => t.id === id)
  const move = (id: number, fromProjectId: number | null, projectId: number | null) => request(`/tasks/${id}/project`, { fromProjectId, projectId })
  const before = await task(taskId)
  await assert.rejects(move(taskId, projectId, 999), /已登记/)
  await assert.rejects(request(`/tasks/${taskId}/project`, { fromProjectId: projectId }), /已登记/)
  await move(taskId, projectId, other)
  await assert.rejects(move(taskId, projectId, null), /已变更/)
  await assert.rejects(request(`/tasks/${taskId}/project`, { projectId }), /已变更/)
  assert.deepEqual(await task(taskId), { ...before, projectId: other })
  assert.equal((await request(`/runs/${latest.runId}/report`)).changes.tree, latest.tree)
  await assert.rejects(request('/tasks', { projectId: other, goal: '跨项目起点', startFrom: latest }), /未找到匹配/)
  assert.deepEqual(calls(app.dir), [])
  const run = async (requestId: string) => {
    const { id } = await request(`/tasks/${child}/runs`, { agentId, requestId })
    await waitRun(app, id, r => r.status === 'failed')
    return JSON.parse(readFileSync(join(app.dir, 'observed.jsonl'), 'utf8').trim().split('\n').at(-1)!)
  }
  assert.equal((await run('pinned')).prior.tree, selected.tree)
  await move(child, projectId, other)
  assert.equal((await task(child)).startDetached, true)
  const moved = await run('new-scope')
  assert.equal(moved.cwd, realpathSync.native(app.second))
  assert.equal(moved.prior, undefined)
  await move(child, other, null)
  await move(child, null, projectId)
  assert.equal((await run('back')).prior.tree, selected.tree)
})

test('移动后重开不能用目标目录替换已验收版本，也不能用补充或复核带入旧代码', async t => {
  const app = await launch(undefined, probe)
  t.after(app.close)
  const { request } = app
  const { projectId, agentId, taskId, latest } = await historyFixture(app)
  const { id: other } = await request('/projects', { path: app.second })
  const path = '/tasks/' + taskId
  await request(path + '/project', { fromProjectId: projectId, projectId: other })
  const [task] = await request('/tasks')
  const transferId = task.teamChanges.findLast((c: { kind: string }) => c.kind === 'transfer').id
  const acceptanceId = task.acceptances[0].id
  await assert.rejects(request(path + '/after-accept', { action: 'continue', acceptanceId, transferId,
    projectId: other, text: '继续原代码', requestId: 'wrong-project' }), /当前项目/)
  assert.deepEqual(await request('/tasks'), [task])
  await request(path + '/after-accept', { action: 'reopen', acceptanceId, requestId: 'reopen' })
  const follow = { agentId, requestId: 'wrong', question: '修改', sourceRunId: latest.runId }
  await assert.rejects(request(path + '/runs', follow), /当前项目/)
  await assert.rejects(request(path + '/runs', { ...follow, review: { projectId: other, ownerChangeId: transferId, revision: latest.tree } }), /原代码树/)
  await assert.rejects(request(path + '/runs', { agentId, transferId, requestId: 'advance', collaborate: true, consultantIds: [] }), /验收.*项目/)
  await assert.rejects(request(path + '/runs', { agentId, requestId: 'direct' }), /验收.*项目/)
  assert.deepEqual((await request('/tasks'))[0].runs, task.runs)
  assert.deepEqual(calls(app.dir), [])
})

test('独立交付无指定代码快照，重开并关联项目后仍可从该项目开始', async t => {
  const app = await launch(undefined, probe)
  t.after(app.close)
  const { agentId, projectId } = await prepare(app)
  const { request } = app
  await request('/tasks', { goal: '检查工具名单' })
  const run = await request('/tasks/1/runs', { agentId, requestId: 'first' })
  await waitRun(app, run.id, r => r.status === 'succeeded')
  await request('/tasks/1/accept', { runId: run.id })
  const acceptanceId = (await request('/tasks'))[0].acceptances[0].id
  await request('/tasks/1/after-accept', { action: 'reopen', acceptanceId, requestId: 'reopen' })
  await request('/tasks/1/project', { projectId })
  const { id } = await request('/tasks/1/runs', { agentId, requestId: 'advance' })
  await waitRun(app, id, r => r.status === 'failed')
  assert.deepEqual(JSON.parse(readFileSync(join(app.dir, 'observed.jsonl'), 'utf8')), { id, cwd: realpathSync.native(app.project) })
})

test('移出项目后私聊旧卡失效，重新核对也不能用旧目录复核或补充', async t => {
  const app = await launch(undefined, probe)
  t.after(app.close)
  const { request } = app
  const { projectId, taskId, agentId, latest } = await historyFixture(app)
  const path = `/tasks/${taskId}`
  const [accepted] = await request('/tasks')
  const transferId = accepted.teamChanges.findLast((c: { kind: string }) => c.kind === 'transfer').id
  const receipt = await request(path + '/after-accept', { action: 'reopen', acceptanceId: accepted.acceptances[0].id, requestId: 'reopen-move' })
  const [opened] = await request('/tasks')
  assert.equal(opened.workRevision, receipt.entryId)
  assert.equal(opened.startingRunId, accepted.acceptedRunId)
  assert.equal(opened.closedAt, null)
  assert.equal(opened.archivedAt, null)
  assert.deepEqual(opened.acceptances, accepted.acceptances)
  await assert.rejects(request(path + '/runs', { requestId: 'wrong-null', agentId, projectId: null }), /所属项目/)
  const { id: contact } = await request('/agents', { name: '青禾', role: '复核', provider: 'lab', model: 'scout' })
  await assert.rejects(request('/mail', { requestId: 'legacy', agentId: contact, question: `复核工作 #${taskId}`, localOnly: true }), /旧版本地查询已停用/)
  assert.deepEqual(calls(app.dir), [])
  const letter = await request('/mail', { requestId: 'review', agentId: contact,
    question: `工作 #${taskId} 核对现行工作 task_get ${taskId} ${latest.runId}` })
  await request(`/mail/${letter.id}/wake`, {})
  await t.waitFor(async () => {
    const [reply] = await request('/mail')
    assert.equal(reply.id, letter.id)
    assert.equal(reply.status, 'succeeded', reply.error)
    assert.deepEqual(reply.work.ids, [taskId])
  }, { timeout: 10000 })
  const lookup = calls(app.dir)
  assert.equal(lookup.length, 1)
  const card = `/mail/${letter.id}/work/${taskId}`
  const confirm = (stamp: string, action: string) => request(card, { stamp, agentId: contact,
    command: { action, agentId: contact, presetId: null, runId: latest.runId, revision: latest.tree, text: '核对版本' } })
  const before = await request(card)
  await request(path + '/project', { fromProjectId: projectId, projectId: null })
  await assert.rejects(confirm(before.stamp, 'review'), /已变化/)
  const fresh = await request(card)
  assert.notEqual(fresh.stamp, before.stamp)
  assert.equal(fresh.task.projectId, null)
  await assert.rejects(request(path + '/runs', { agentId, transferId, projectId: null, requestId: 'owner-move', collaborate: true }), /验收.*项目/)
  await assert.rejects(request(path + '/runs', { agentId, transferId, projectId, requestId: 'owner-stale', collaborate: true }), /所属项目/)
  await assert.rejects(confirm(fresh.stamp, 'supplement'), /原代码树/)
  await assert.rejects(confirm(fresh.stamp, 'review'), /当前项目/)
  assert.deepEqual(await request(card), fresh)
  assert.equal((await request('/mail'))[0].work.receipts, undefined)
  assert.deepEqual(calls(app.dir), lookup)
})
