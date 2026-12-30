import assert from 'node:assert/strict'
import test from 'node:test'
import { launch, waitRun, messages, calls, prepare, serve } from './fixture.ts'
import type { Run } from '../src/model.ts'

const streaming = (run: Run) => run.status === 'running' && run.output.length > 0

test('停止请求绑定 Run，准备中、流式输出中和迟到的停止分别生效', async t => {
  const app = await launch()
  t.after(app.close)
  const config = await prepare(app)
  const { id } = await app.request('/tasks', { goal: '查启动入口', ...config })
  const dispatch = (requestId: string) => app.request('/tasks/' + id + '/runs', { requestId, agentId: config.agentId })
  const stop = (runId: string) => app.request('/runs/' + runId + '/stop', {})
  const early = await dispatch('early')
  await stop(early.id)
  const initial = await waitRun(app, early.id, r => r.status === 'stopped')
  if (initial.available) assert.equal(messages(app.dir, initial.sessionId!).at(-1).stopReason, 'aborted')
  else assert.equal(calls(app.dir).length, 0)

  const first = await dispatch('one')
  const second = await dispatch('two')
  const part = await waitRun(app, first.id, streaming)
  await stop(first.id)
  const active = await waitRun(app, second.id, r => !!r.sessionId)
  assert.notEqual(part.sessionId, active.sessionId)
  const stopped = await waitRun(app, first.id, r => r.status === 'stopped')
  assert.ok(stopped.output.startsWith(part.output))
  assert.equal(stopped.lastActivity, '读取 README.md')
  assert.equal(messages(app.dir, stopped.sessionId!).at(-1).stopReason, 'aborted')
  await stop(first.id)
  const done = await waitRun(app, second.id, r => r.status === 'succeeded')
  assert.equal(messages(app.dir, done.sessionId!).at(-1).stopReason, 'stop')
  assert.equal(calls(app.dir).length, initial.available ? 3 : 2)
})

test('第二个服务不能接管，原进程退出后重启记中断且不重放', async t => {
  const app = await launch()
  t.after(app.close)
  const config = await prepare(app, app.project, 'review')
  await app.request('/tasks', { goal: '查启动入口', ...config })
  const dispatch = { requestId: 'lost', agentId: config.agentId }
  const { id } = await app.request('/tasks/1/runs', dispatch)
  const part = await waitRun(app, id, streaming)
  await assert.rejects(serve(app.dir, app.dir).then(async other => { await other.close() }), /启动失败/)
  await waitRun(app, id, streaming)
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const lost = await waitRun(next, id, r => r.status === 'interrupted')
  assert.ok(lost.output.startsWith(part.output))
  assert.equal(lost.lastActivity, '读取 README.md')
  assert.equal(lost.sessionId, part.sessionId)
  assert.equal((await next.request('/tasks/1/runs', dispatch)).id, id)
  assert.equal(calls(app.dir).length, 1)
})
