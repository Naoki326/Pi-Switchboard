import assert from 'node:assert/strict'
import test from 'node:test'
import { launch, prepare } from './fixture.ts'
import type { Desk } from '../src/model.ts'
import type { DeskDelta } from '../src/desk-delta.ts'

test('工作台增量只返回变化的条目，基线失效或切换工作时补发快照', { timeout: 20000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const unchanged = await app.request('/tasks', { goal: '不变的工作', context: '无需重传的长背景'.repeat(4096) })
  const work = await app.request('/tasks', { goal: '将归档的工作' })

  function read(work = 0, base?: string, delta = true) {
    const headers: Record<string, string> = {}
    if (delta) headers['A-IM'] = 'switchboard-desk'
    if (base) Object.assign(headers, { 'If-None-Match': base, 'Cache-Control': 'max-age=0' })
    return fetch(`${app.url}/api/desk?work=${work}`, { headers, signal: AbortSignal.timeout(4000) })
  }
  const first = await read()
  assert.equal(first.status, 200)
  const snapshot: Desk = await first.json()
  assert.deepEqual(snapshot.tasks.map(x => x.id), [work.id, unchanged.id])
  const base = first.headers.get('ETag')!
  assert(base)
  const idle = await read(0, base)
  assert.equal(idle.status, 304)
  assert.equal(await idle.text(), '')

  await app.request(`/tasks/${work.id}/archive`, { archived: true })
  const newTask = await app.request('/tasks', { goal: '新工作排在最前' })
  await app.request(`/agents/${agentId}/delete`, {})
  const changed = await read(0, base)
  assert.equal(changed.status, 226)
  assert.equal(changed.headers.get('Delta-Base'), base)
  const body = await changed.text()
  const patch: DeskDelta = JSON.parse(body)
  assert(patch.tasks)
  assert.deepEqual(patch.tasks.order, [newTask.id, work.id, unchanged.id])
  assert.deepEqual(patch.tasks.upsert.map(x => x.id), [newTask.id, work.id])
  assert.ok(patch.tasks.upsert[1].archivedAt)
  assert.deepEqual(patch.agents, { order: [], upsert: [] })
  assert.equal(patch.projects, undefined)
  assert.equal(patch.crews, undefined)
  assert.ok(Buffer.byteLength(body) < 10000)
  const nextTag = changed.headers.get('ETag')!
  assert.equal((await read(0, nextTag)).status, 304)

  for (const response of [await read(work.id, nextTag), await read(0, '"absent"'), await read(0, base, false)]) {
    assert.equal(response.status, 200)
    assert.equal((await response.json()).tasks.length, 3)
  }
})
