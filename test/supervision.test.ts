import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { calls, launch, waitRun } from './fixture.ts'
import { cancellationTarget } from '../src/task-state.ts'
import type { Task } from '../src/model.ts'

type App = Awaited<ReturnType<typeof launch>>
const preload = new URL('data:text/javascript,process.env.SWITCHBOARD_SLOTS="1";process.env.SWITCHBOARD_IDLE_MS="1800"')
async function setup(app: App) {
  await app.request('/agents', { name: '负责人', role: '制作', model: 'scout', provider: 'lab' })
  return (key: string) => app.request('/tasks/advance', { goal: '恢复回环目标 ' + key, agentId: 1, requestId: key })
}
const task = async (app: App, id: number): Promise<Task> => (await app.request('/tasks')).find((t: Task) => t.id === id)
async function recovered(app: App, id: number) {
  for (let n = 0; n < 170; n++) {
    const current = await task(app, id)
    if (current.runs[0].status === 'succeeded') return current
    await delay(100)
  }
  throw Error(JSON.stringify((await task(app, id)).runs))
}

test('工位无进展后先让其他工作补位；退避期间重启仍能接续，不重发已登记动作', async t => {
  let count = 0
  const app = await launch(undefined, { preload, beforeReply: async () => { if (++count === 2) await delay(5000) } })
  t.after(app.close)
  const start = await setup(app)
  const slow = await start('slow')
  await waitRun(app, slow.runId, () => count === 2)
  const fast = await start('fast')
  const queued = (await task(app, fast.id)).runs[0]
  assert.equal(queued.slot?.queued, true)
  assert.equal(queued.slot?.position, 1)
  await waitRun(app, fast.runId, r => r.status === 'succeeded')
  const [timedOut] = (await task(app, slow.id)).runs
  assert.match(timedOut.error!, /无进展/)
  assert.equal(timedOut.supervision?.state, 'retry')
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const done = await recovered(next, slow.id)
  assert.equal(done.runs.length, 2)
  assert.equal(done.runs[0].retryOf, slow.runId)
  assert.equal(done.board.filter(e => e.text === '已保存第一步').length, 1)
})

test('模型返回 503 后自动接续，不会把失败当交付；400 和远端未知均不重投', async t => {
  let count = 0
  let fault: Error | Response = new Response('busy', { status: 503 })
  const app = await launch(undefined, { async beforeReply() {
    if (++count === 2) throw fault
  } })
  t.after(app.close)
  const start = await setup(app)
  const { id, runId } = await start('temporary')
  const first = await waitRun(app, runId, r => r.status === 'failed')
  assert.match(first.error!, /HTTP 503/)
  assert.equal(first.supervision?.state, 'retry')
  const done = await recovered(app, id)
  assert.equal(done.runs[0].retryOf, runId)
  assert.equal(done.runs[1].status, 'failed')
  assert.equal(done.runs[1].supervision?.state, 'resumed')
  assert.equal(calls(app.dir).length, 2)

  for (const [status, state] of [[400, 'finished'], [504, 'unknown']] as const) {
    fault = status === 400 ? Error('ECONNRESET') : new Response('ETIMEDOUT', { status })
    count = 0
    const job = await start(`blocked-${status}`)
    const failed = await waitRun(app, job.runId, r => r.status === 'failed')
    assert.equal(failed.supervision?.state, 'blocked')
    if (status === 400) assert.match(failed.error!, /HTTP 400/)
    const { requests } = await app.request(`/usage/run/${job.runId}`)
    assert.equal(requests.length, 2)
    assert.equal(requests[0].status, 200)
    assert.equal(requests[1].status, status)
    assert.equal(requests[1].state, state)
    assert.equal((await task(app, job.id)).runs.length, 1)
    assert.equal(count, 2)
  }
})

test('退避期间停止、接回、取消再重开或归档，均不会再次唤醒', async t => {
  const app = await launch(undefined, { async beforeReply() { throw new Response('busy', { status: 503 }) } })
  t.after(app.close)
  const start = await setup(app)
  for (const action of ['stop', 'transfer', 'cancel', 'archive']) {
    const { id, runId } = await start(action)
    const first = await waitRun(app, runId, r => r.status === 'failed')
    assert.match(first.error!, /HTTP 503/)
    assert.equal(first.supervision?.state, 'retry')
    if (action === 'stop') assert.equal((await app.request('/runs/' + runId + '/stop', {})).requested, true)
    if (action === 'cancel') {
      const receipt = await app.request('/tasks/' + id + '/cancel', cancellationTarget(await task(app, id)))
      await app.request('/tasks/' + id + '/reopen', receipt)
    }
    if (action === 'archive') await app.request('/tasks/' + id + '/archive', { archived: true })
    if (action === 'transfer') await app.request('/tasks/' + id + '/team', {
      revision: (await task(app, id)).teamChanges.at(-1)!.id, ownerAgentId: null, participantIds: [],
    })
  }
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  for (const item of await next.request('/tasks')) {
    assert.equal(item.runs.length, 1)
    assert.equal(item.runs[0].supervision.state, 'blocked')
  }
  assert.equal(calls(next.dir).length, 4)
})
