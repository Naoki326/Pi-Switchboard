import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch, waitRun, messages, calls, prepare } from './fixture.ts'

test('重发只调查一次，模型使用真实文件；切换目录或修改源码会改变交付', async t => {
  const app = await launch()
  t.after(app.close)
  const goal = '核对 src/start.ts 的加载次数'
  const config = await prepare(app)
  const { id } = await app.request('/tasks', { goal, ...config, context: '新版本', criteria: '引用调用行' })
  const path = '/tasks/' + id + '/runs'
  const body = { requestId: 'delegation', agentId: config.agentId }
  const [a,b] = await Promise.all([app.request(path, body), app.request(path, body)])
  assert.equal(a.id, b.id)
  const active = await waitRun(app, a.id, r => r.status === 'running' && !!r.output)
  const finished = await waitRun(app, a.id, r => r.status === 'succeeded')
  assert.ok(finished.output.length > active.output.length)
  assert.match(finished.output, /await loadOrders/)
  assert.match(finished.output, /第 3、4 行/)
  assert.equal(finished.executor, '北辰')
  assert.ok(finished.sessionId && finished.available && finished.endedAt)
  const history = messages(app.dir, finished.sessionId)
  assert.equal(history.at(-1).stopReason, 'stop')
  assert.equal(history.at(-1).provider, 'lab')
  assert.equal(history.at(-1).content[0].text, finished.output)
  const result = history.find(m => m.role === 'toolResult')
  assert.equal(result.toolName, 'read')
  const { events, output } = await app.request('/runs/' + a.id + '/report')
  assert.equal(output, finished.output)
  assert.equal(events[0].path, 'src/start.ts')
  assert.equal(events[0].result, result.content[0].text)
  assert.ok(events[0].endedAt)
  const requests = calls(app.dir)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].model, 'scout')
  for (const expected of [goal, '新版本', '引用调用行', '分析冷启动链路']) {
    assert.ok(JSON.stringify(requests[0].messages).includes(expected), expected)
  }
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  assert.equal((await next.request(path, body)).id, a.id)
  const [task] = await next.request('/tasks')
  assert.equal(task.owner, '我')
  assert.deepEqual(task.runs, [finished])
  assert.equal(calls(app.dir).length, 1)
  const other = await next.request('/tasks', { goal, ...await prepare(next, next.second) })
  const again = await next.request('/tasks/' + other.id + '/runs', body)
  const stock = await waitRun(next, again.id, r => r.status === 'succeeded')
  assert.match(stock.output, /await loadStock/)
  assert.match(stock.output, /第 2 行/)
  assert.doesNotMatch(stock.output, /loadOrders/)
  const target = join(next.second, 'src/start.ts')
  const nonce = crypto.randomUUID()
  writeFileSync(target, 'export const version = "' + nonce + '"')
  const changed = await next.request('/tasks/' + other.id + '/runs', { ...body, requestId: 'change' })
  assert.ok((await waitRun(next, changed.id, r => r.status === 'succeeded')).output.includes(nonce))
  assert.equal(readFileSync(target, 'utf8'), 'export const version = "' + nonce + '"')
})
