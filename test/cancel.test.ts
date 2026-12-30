import assert from 'node:assert/strict'
import test from 'node:test'
import type { Task } from '../src/model.ts'
import { cancellationTarget } from '../src/task-state.ts'
import { prioritized, summarize } from '../web/work.ts'
import { calls, launch, waitRun } from './fixture.ts'
import { assignOwner, codeId, revision, seed } from './artifact-fixture.ts'

test('取消退回的工作：重启保留版本、讨论和执行；移出归档不重开，重开不自动执行', async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const owner = await assignOwner(app)
  const path = '/tasks/1'
  const read = async (server: typeof app): Promise<Task> => (await server.request('/desk')).tasks.find((task: Task) => task.id === 1)
  const pending = await read(app)
  await assert.rejects(app.request(path + '/cancel', cancellationTarget(pending)), /需跟进/)
  await app.request(path + '/reject', { runId: codeId, revision: revision.tree, reason: '仍有空字段' })
  const before = await read(app)
  const report = await app.request(`/runs/${codeId}/report`)
  assert.equal(summarize(before).phase, '需跟进')
  const target = cancellationTarget(before)
  await assert.rejects(app.request(path + '/cancel', { ...target, latestRunId: 'report' }), /已变化/)
  const { canceledAt } = await app.request(path + '/cancel', target)
  assert.ok(canceledAt)
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const canceled = await read(next)
  assert.equal(summarize(canceled).phase, '已取消')
  assert.deepEqual(canceled, { ...before, canceledAt, board: canceled.board })
  assert.deepEqual(canceled.board.slice(0, -1), before.board)
  assert.match(canceled.board.at(-1)!.text, /取消工作/)
  assert.deepEqual(await next.request(`/runs/${codeId}/report`), report)
  const rows = prioritized((await next.request('/desk')).tasks)
  assert.deepEqual(rows.map(row => row.phase), ['待复核', '已取消'])
  const send = (action: string, body: object) => next.request(path + '/' + action, body)
  const run = { agentId: owner.id, requestId: 'retry' }
  await assert.rejects(send('runs', run), /重新开启/)
  await assert.rejects(send('accept', { runId: 'report' }))
  await assert.rejects(send('reopen', { canceledAt: '旧页面' }), /已变化/)
  await send('archive', { archived: true })
  assert.ok((await read(next)).archivedAt)
  await send('archive', { archived: false })
  assert.deepEqual(await read(next), canceled)
  await send('reopen', { canceledAt })
  await assert.rejects(send('cancel', target), /已变化/)
  const opened = await read(next)
  assert.deepEqual(opened, { ...before, board: opened.board })
  assert.equal(summarize(opened).phase, '需跟进')
  assert.match(opened.board.at(-1)!.text, /重新开启/)
  assert.deepEqual(calls(app.dir), [])
  const { id } = await send('runs', run)
  await waitRun(next, id, r => r.status === 'succeeded')
  assert.equal(summarize(await read(next)).phase, '待复核')
  assert.equal(calls(app.dir).length, 1)
})

test('运行中不能用取消代替停止；在归档内取消与重新开启都不改归档或执行结果', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const { id: agentId } = await request('/agents', { name: '北辰', role: '调研', provider: 'lab', model: 'scout' })
  const { id } = await request('/tasks', { goal: '核对差异' })
  const path = `/tasks/${id}`
  const read = async (): Promise<Task> => (await request('/desk')).tasks[0]
  const run = await request(path + '/runs', { agentId, requestId: 'start' })
  await assert.rejects(request(path + '/cancel', cancellationTarget(await read())), /需跟进/)
  await request('/runs/' + run.id + '/stop', {})
  await waitRun(app, run.id, r => r.status === 'stopped')
  await request(path + '/archive', { archived: true })
  const stopped = await read()
  assert.ok(stopped.archivedAt)
  assert.equal(stopped.canceledAt, null)
  assert.equal(summarize(stopped).phase, '需跟进')
  const receipt = await request(path + '/cancel', cancellationTarget(stopped))
  assert.equal((await read()).archivedAt, stopped.archivedAt)
  await request(path + '/reopen', receipt)
  const reopened = await read()
  assert.equal(reopened.archivedAt, stopped.archivedAt)
  assert.deepEqual(reopened.runs, stopped.runs)
  assert.equal(reopened.acceptedAt, null)
})
