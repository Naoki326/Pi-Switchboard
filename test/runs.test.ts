import assert from 'node:assert/strict'
import test from 'node:test'
import { launch, waitRun, messages, calls } from './fixture.ts'

test('并发重发、刷新和重启重发只进行一次只读调查', async t => {
  const app = await launch()
  t.after(app.close)
  const goal = '比较两种导出方案'
  const { id } = await app.request('/tasks', { goal })
  assert.equal(calls(app.dir).length, 0)
  const path = '/tasks/' + id + '/runs'
  const body = { requestId: 'delegation' }
  const [a,b] = await Promise.all([app.request(path, body), app.request(path, body)])
  assert.equal(a.id, b.id)
  const active = await waitRun(app, a.id, r => r.status === 'running' && !!r.output)
  const finished = await waitRun(app, a.id, r => r.status === 'succeeded')
  assert.ok(finished.output.length > active.output.length)
  assert.match(finished.output, /CSV/)
  assert.match(finished.output, /JSON/)
  assert.match(finished.evidence, /"导出,示例"/)
  assert.equal(finished.executor, 'Architect')
  assert.ok(finished.sessionId && finished.available && finished.endedAt)
  const history = messages(app.dir, finished.sessionId)
  assert.equal(history.at(-1).stopReason, 'stop')
  assert.equal(history.at(-1).provider, 'switchboard')
  assert.equal(history.at(-1).content[0].text, finished.output)
  assert.equal(history.filter(m => m.role === 'user').length, 1)
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  assert.equal((await next.request(path, body)).id, a.id)
  const [task] = await next.request('/tasks')
  assert.equal(task.owner, '我')
  assert.deepEqual(task.runs, [finished])
  const requests = calls(app.dir)
  assert.equal(requests.length, 1)
  assert.match(requests[0].input, /比较两种导出方案/)
})
