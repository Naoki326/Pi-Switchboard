import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { Task } from '../src/model.ts'
import { ownerView } from '../src/owner-view.ts'
import { progressOf } from '../src/progress.ts'
import { launch, prepare } from './fixture.ts'

test('嵌套分工只等未接续的分支，整批交回后不再承诺接续', { timeout: 25000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  for (const name of ['负责人', '甲', '乙', '丙', '丁']) {
    await app.request('/agents', { name, role: '调查', provider: 'lab', model: name === '负责人' ? 'lead' : 'scout' })
  }
  await app.request('/tasks', { goal: '父项' })
  await app.request('/tasks/1/children', { goal: '嵌套调查演练等待叶子', ownerAgentId: 1 })
  const child = async () => (await app.request('/tasks') as Task[]).find(task => task.id === 2)!
  await app.request('/tasks/2/runs', { agentId: 1, requestId: 'start', transferId: (await child()).teamChanges[0].id,
    consultantIds: [2, 3, 4, 5], autonomous: true })
  await t.waitFor(async () => {
    const { reviews } = await child()
    assert.ok(reviews.some(r => r.assignment === '慢速' && r.status === 'running'))
    assert.ok(reviews.some(r => r.assignment === '方向乙' && r.resumedFrom && r.status === 'succeeded'))
  }, { timeout: 8000 })
  function check(expected: number) {
    const refs = db.prepare('SELECT id FROM pending_rounds WHERE taskId=2').all().map(r => `run:${r.id}`).sort()
    assert.equal(refs.length, expected)
    const { waiting, next } = ownerView(db, 2).native
    assert.deepEqual(waiting.map(w => w.ref).sort(), refs)
    assert.deepEqual(next.map(w => w.ref).sort(), refs)
  }
  check(3)
  await t.waitFor(async () => {
    const [last] = (await child()).runs
    assert.ok(last.resumedFrom && last.status === 'succeeded')
  }, { timeout: 16000 })
  check(0)
})

test('工作流退避时报告等待和已安排重试，重试耗尽后撤下安排', { timeout: 18000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const { projectId, agentId } = await prepare(app)
  const flow = await app.request('/workflows', { name: '退避', enabled: true, goal: '核对失败记录', steps: [
    { id: 'run', kind: 'program', agentId, text: 'exit 1', verify: 'test -s x', timeoutSeconds: 8, retries: 1 },
  ] })
  const { taskId } = await app.request(`/workflows/${flow.id}/start`, { requestId: 'one', projectId, revision: flow.revision })
  const instance = async () => (await app.request('/workflows')).instances[0]
  await t.waitFor(async () => assert.ok(Date.parse((await instance()).retryAt) > Date.now()), { timeout: 7000 })
  const [task]: Task[] = await app.request('/tasks')
  assert.equal(task.workflowStatus, 'ready')
  assert.deepEqual(task.runs.map(r => r.status), ['failed'])
  assert.equal(task.runs[0].id, (await instance()).runId)
  assert.match(progressOf(task).description, /等待派发/)
  const before = ownerView(db, taskId).native
  assert.notEqual(before.phase, '进行中')
  assert.deepEqual(before.waiting.map(w => w.text), ['工作流等待自动重试'])
  assert.deepEqual(before.next.map(w => w.text), ['已安排自动重试'])
  await t.waitFor(async () => assert.equal((await instance()).status, 'failed'), { timeout: 8000 })
  const [done]: Task[] = await app.request('/tasks')
  assert.deepEqual(done.runs.map(r => r.status), ['failed', 'failed'])
  assert.equal(done.runs[1].id, task.runs[0].id)
  assert.match(progressOf(done).description, /工作流执行失败/)
  const after = ownerView(db, taskId).native
  assert.equal(after.phase, '需跟进')
  assert.ok(after.waiting.some(w => w.text === '工作流执行失败'))
  assert.ok(!after.waiting.some(w => w.text.includes('自动重试')))
  assert.deepEqual(after.next, [])
})
