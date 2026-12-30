import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { calls, launch, prepare } from './fixture.ts'

export const hook = {
  name: '构建结果', enabled: true, projectId: null, goal: '修复构建',
  trigger: { kind: 'webhook', field: 'build.status', equals: 'failed' },
}

export async function deliver(url: string, id: number, key: string, body: object, delivery?: string) {
  return fetch(`${url}/api/hooks/${id}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Switchboard-Key': key,
      ...(delivery && { 'Idempotency-Key': delivery }) }, body: JSON.stringify(body),
  })
}

test('Webhook 鉴权、过滤与并发重投，触发记录关联工作，密钥轮换和停用不丢历史', async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId } = await prepare(app)
  const { request, url } = app
  const config = { ...hook, projectId }
  const { id, key } = await request('/events', config)
  const body = { build: { status: 'failed', number: 345 } }
  const send = (key: string, data = body) => deliver(url, id, key, data, 'build-345')
  assert.equal((await send('invalid')).status, 401)
  assert.equal((await deliver(url, id, key, { build: { status: 'ok' } })).status, 200)
  assert.equal((await request('/desk')).tasks.length, 0)
  const pair = await Promise.all([send(key), send(key)])
  const [a, b] = await Promise.all(pair.map(r => r.json()))
  assert.equal(a.taskId, b.taskId)
  assert.equal((await send(key, { build: { status: 'failed', number: 346 } })).status, 409)
  const tasks = await request('/tasks')
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].id, a.taskId)
  assert.equal(tasks[0].projectId, projectId)
  assert.match(tasks[0].context, /345/)
  assert.equal(tasks[0].runs.length, 0)
  const view = await request('/events')
  assert.doesNotMatch(JSON.stringify(view), new RegExp(key))
  assert.deepEqual(view.history.map((h: {status: string}) => h.status), ['created', 'filtered'])
  const { key: next } = await request(`/events/${id}/rotate`, {})
  assert.equal((await send(key)).status, 401)
  assert.equal((await send(next)).status, 200)
  const change = { ...config, enabled: false, revision: view.sources[0].revision }
  await request(`/events/${id}`, change)
  await assert.rejects(request(`/events/${id}`, change), /刷新/)
  assert.equal((await deliver(url, id, next, body)).status, 409)
  assert.equal((await request('/events')).history[0].status, 'disabled')
  assert.deepEqual(calls(app.dir), [])
})

test('定时任务关页仍触发，重启只补最近一期，单次执行不重放，停用阻止后续工作', async t => {
  const first = await launch()
  t.after(first.close)
  const start = new Date(Date.now() + 1300).toISOString()
  for (const every of [null, 60]) await first.request('/events', { ...hook, name: every ? '周期' : '单次',
    trigger: { kind: 'timer', start, every } })
  await first.close()
  await setTimeout(Math.max(0, Date.parse(start) - Date.now()))
  const app = await launch(first.dir)
  t.after(app.close)
  const { sources, history } = await app.request('/events')
  assert.equal(history.length, 2)
  assert.equal(sources[1].enabled, false)
  assert.ok(Date.parse(sources[0].nextAt) > Date.now())
  await app.request('/events/' + sources[0].id, { ...sources[0], enabled: false })
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  assert.equal((await next.request('/desk')).tasks.length, 2)
  assert.ok((await next.request('/events')).sources.every((s: {enabled:boolean}) => !s.enabled))
  assert.deepEqual(calls(app.dir), [])
})
