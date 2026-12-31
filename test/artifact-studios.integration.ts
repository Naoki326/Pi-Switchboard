import assert from 'node:assert/strict'
import test from 'node:test'
import { launch, prepare, waitRun } from './fixture.ts'
import { packages, sample } from './artifact-catalog-fixture.ts'

test('两工作室共用源码但分别刷新，同名异项目独立，未采用预览只随本交付', { timeout: 90000 }, async t => {
  const a = await launch()
  t.after(a.close)
  const b = await launch()
  t.after(b.close)
  const shared = await prepare(a)
  const other = await prepare(b, a.project)
  const separate = await a.request('/projects', { path: a.second })
  const current = sample('shared'), next = sample('shared', '2.0.0'), local = sample('shared', '1.0.0', 'local')
  const preview = sample('draft')
  packages(a.project, [preview])
  packages(a.project, [current])
  packages(a.second, [local])
  async function deliver(app: typeof a, projectId: number, agentId: number, context = '') {
    const task = await app.request('/tasks', { projectId, goal: '目录隔离回环', context })
    const { id } = await app.request(`/tasks/${task.id}/runs`, { agentId, requestId: crypto.randomUUID() })
    const run = await waitRun(app, id, r => r.status === 'succeeded', 30000)
    assert.equal(run.access, 'develop')
    const path = `/runs/${id}/artifact`
    const { digest } = await app.request(path)
    assert.ok(digest)
    return async (expected: typeof current, source = 'project') => {
      assert.equal((await app.request(path)).digest, digest)
      const { views } = await app.request(path + '/views')
      const view = views.find((v: { id: string }) => v.id === expected.pin.id)
      assert.equal(view?.source, source)
      assert.equal(view.digest, expected.pin.digest)
      assert.equal((await app.request(path + '/views/' + view.id)).module, expected.module.toString())
      if (source === 'project') assert.equal(views.length, 1)
    }
  }
  const readA = await deliver(a, shared.projectId, shared.agentId)
  const readB = await deliver(b, other.projectId, other.agentId)
  const readLocal = await deliver(a, separate.id, shared.agentId)
  const draft = await deliver(a, shared.projectId, shared.agentId, '预览索引 ' + JSON.stringify({ views: [preview.pin] }))
  await draft(preview, 'preview')
  await readA(current)
  await readB(current)
  await readLocal(local)
  await deliver(a, shared.projectId, shared.agentId)
  await draft(preview, 'preview')
  packages(a.project, [next])
  await deliver(a, shared.projectId, shared.agentId)
  await readA(next)
  await draft(next)
  await readLocal(local)
  await readB(current)
  await deliver(b, other.projectId, other.agentId)
  await readB(next)
})
