import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import { cancellationTarget } from '../src/task-state.ts'
import type { Task } from '../src/model.ts'

async function paused(t: TestContext, kind: 'answer' | 'workflow' | 'dependency') {
  let app = await launch()
  t.after(async () => { await app.close(); rmSync(app.dir, { recursive: true, force: true }) })
  const { agentId, projectId } = await prepare(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  db.exec(`CREATE TRIGGER hold_claim BEFORE UPDATE OF state ON continuations
    WHEN new.state='claimed' AND new.kind='${kind}' BEGIN SELECT raise(ignore); END`)
  db.close()
  const request = (path: string, data?: object) => app.request(path, data)
  const task = async (id = 1) => (await request('/tasks') as Task[]).find(task => task.id === id)!
  const flow = async () => (await request('/workflows')).instances[0]
  return { request, task, flow, agentId, get app() { return app },
    async start(step: object) {
      const definition = await request('/workflows', { name: '核查', enabled: true, goal: '核对条款', steps: [{ id: 'first', agentId, ...step }] })
      await request(`/workflows/${definition.id}/start`, { requestId: 'start', revision: definition.revision,
        projectId: kind === 'workflow' ? projectId : null })
      await t.waitFor(async () => assert.equal((await flow()).status, kind === 'workflow' ? 'running' : 'question'), { timeout: 7000 })
    },
    async release() {
      await app.close()
      const offline = new DatabaseSync(join(app.dir, 'board.sqlite'))
      offline.exec('DROP TRIGGER hold_claim')
      offline.close()
      app = await launch(app.dir)
    },
  }
}

test('工作流停止时撤回排队的答复，原话保留但不派发', { timeout: 20000 }, async t => {
  const f = await paused(t, 'answer')
  await f.start({ kind: 'agent', text: '先提问' })
  const question = (await f.task()).board.find(e => e.kind === 'question')!
  const { id } = await f.request(`/board/${question.id}/answer`, { text: '已核实', resume: true })
  const item = await f.flow()
  assert.equal(item.runId, id)
  await f.request('/workflows/tasks/1', { revision: item.revision, action: 'stop' })
  await f.release()
  assert.equal((await f.flow()).status, 'stopped')
  assert.equal((await f.task()).runs[0].status, 'stopped')
  assert.equal((await f.task()).board.find(e => e.id === question.id)?.answer, '已核实')
  assert.equal(calls(f.app.dir).length, 1)
})

test('已认领的程序运行中改要求，脚本即使退出正常也不重试或交付', { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId, projectId } = await prepare(app)
  const definition = await app.request('/workflows', { name: '核查', enabled: true, goal: '核对条款', steps: [{
    id: 'first', agentId, kind: 'program', text: 'echo started; sleep 1; echo built > result', verify: 'grep -qx built result', timeoutSeconds: 10, retries: 1,
  }] })
  await app.request(`/workflows/${definition.id}/start`, { requestId: 'start', revision: definition.revision, projectId })
  const flow = async () => (await app.request('/workflows')).instances[0]
  const id = await t.waitFor(async () => { const { runId } = await flow(); assert.ok(runId); return runId })
  await waitRun(app, id, r => r.output.includes('started'))
  await app.request('/tasks/1/requirements', { key: '1:0', decision: 0, text: '不再执行制表程序' })
  await t.waitFor(async () => assert.ok(['stopped', 'failed', 'completed'].includes((await flow()).status)), { timeout: 15000 })
  assert.equal((await app.request('/tasks'))[0].runs.length, 1)
  assert.notEqual((await flow()).status, 'completed')
})

test('认领前改变要求，未执行的程序不能消耗重试次数自动复活', { timeout: 20000 }, async t => {
  const f = await paused(t, 'workflow')
  await f.start({ kind: 'program', text: 'echo built > result', verify: 'grep -qx built result', timeoutSeconds: 10, retries: 1 })
  await f.request('/tasks/1/requirements', { key: '1:0', decision: 0, text: '不再执行制表程序' })
  await f.release()
  await t.waitFor(async () => assert.notEqual((await f.flow()).status, 'running'), { timeout: 5000 })
  const item = await f.flow()
  assert.equal(item.status, 'stopped')
  assert.equal(item.retryAt, undefined)
  assert.equal((await f.task()).runs.length, 1)
})

test('来源取消后，换请求号也不能从普通重试入口派发已失效的接续', { timeout: 20000 }, async t => {
  const f = await paused(t, 'dependency')
  const { agentId } = f
  await f.request('/tasks', { goal: '汇总调查' })
  for (const goal of ['调查', '复核']) await f.request('/tasks/1/children', { goal, ownerAgentId: agentId })
  const source = await f.request('/tasks/2/runs', { requestId: 'source', agentId })
  await waitRun(f.app, source.id, run => run.status === 'succeeded')
  await f.request('/tasks/3/dependencies', { target: 3, step: '检查', action: '对读报告', requestId: 'review',
    inputs: [{ source: 2, kind: 'delivery', runId: source.id }] })
  const { id } = (await f.task(3)).runs[0]
  await f.request('/tasks/2/cancel', cancellationTarget(await f.task(2)))
  await f.release()
  await assert.rejects(f.request(`/runs/${id}/retry`, { requestId: 'other' }))
  assert.equal((await f.task(3)).runs.length, 1)
  assert.equal(calls(f.app.dir).length, 1)
})
