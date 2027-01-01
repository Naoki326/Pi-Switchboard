import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { launch, waitRun, messages, calls, prepare, serve, sessionFile } from './fixture.ts'
import type { LiveView } from '../src/live.ts'
import type { Run } from '../src/model.ts'

const streaming = (run: Run) => run.status === 'running' && run.output.length > 0

function handoff(dir: string, id: string) {
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  try {
    return db.prepare(`SELECT r.sessionLeaf,h.receipt FROM runs r JOIN session_handoffs h
      ON h.kind='run' AND h.owner=r.id AND h.sessionId=r.sessionId WHERE r.id=?`).get(id)
  } finally { db.close() }
}

async function checkStopped(app: Awaited<ReturnType<typeof launch>>, part: Run) {
  const stopped = await waitRun(app, part.id, r => r.status === 'stopped')
  assert.equal(stopped.sessionId, part.sessionId)
  assert.equal(stopped.promptDeliveryState, 'received')
  assert.equal(stopped.output, part.output)
  assert.equal(stopped.lastActivity, '读取 README.md')
  assert.equal(stopped.submission, undefined)
  const report = await app.request(`/runs/${part.id}/report`)
  assert.equal(report.output, part.output)
  const read = report.events.at(-1)
  assert.deepEqual([read.tool, read.path, read.failed], ['read', 'README.md', 0])
  assert.equal((await app.request(`/usage/run/${part.id}`)).requests.at(-1).state, 'unknown')

  // Stopping the local stream is not a receipt for a branch in the isolated process.
  const row = handoff(app.dir, part.id)
  assert.equal(row?.sessionLeaf, null)
  assert.equal(row?.receipt, null)
  return stopped
}

test('停止请求绑定 Run，准备中、流式输出中和迟到的停止分别生效', async t => {
  const app = await launch()
  t.after(app.close)
  const config = await prepare(app)
  const { id } = await app.request('/tasks', { goal: '查启动入口', ...config })
  const dispatch = (requestId: string) => app.request('/tasks/' + id + '/runs', { requestId, agentId: config.agentId })
  const stop = (runId: string) => app.request('/runs/' + runId + '/stop', {})
  const early = await dispatch('early')
  assert.equal((await stop(early.id)).requested, true)
  const initial = await waitRun(app, early.id, r => r.status === 'stopped')
  assert.equal(initial.promptDeliveryState, 'unsent')
  assert.equal(initial.available, false)
  assert.equal(calls(app.dir).length, 0)

  const first = await dispatch('one')
  const second = await dispatch('two')
  const part = await waitRun(app, first.id, streaming)
  assert.match(part.output, /启动时显示今日订单数/)
  const stream = await fetch(`${app.url}/api/live/run/${first.id}/stream`, { signal: AbortSignal.timeout(10000) })
  assert.equal(stream.status, 200)
  assert.equal((await stop(first.id)).requested, true)
  const frames: LiveView[] = (await stream.text()).trim().split('\n\n').map(frame => JSON.parse(frame.slice('data: '.length)))
  assert.equal(frames[0].done, false)
  assert.equal(frames[0].text, part.output)
  const last = frames.at(-1)!
  assert.equal(last.done, true)
  assert.equal(last.canSend, false)
  assert.equal(last.text, part.output)
  const stopped = await checkStopped(app, part)
  assert.equal(stopped.available, false)
  const active = await waitRun(app, second.id, r => !!r.sessionId)
  assert.equal(active.status, 'running')
  assert.notEqual(part.sessionId, active.sessionId)
  assert.equal((await stop(first.id)).requested, false)
  const done = await waitRun(app, second.id, r => r.status === 'succeeded')
  assert.equal(done.sessionId, active.sessionId)
  const answer = messages(app.dir, done.sessionId!).at(-1)
  assert.equal(answer.role, 'assistant')
  assert.equal(answer.stopReason, 'stop')
  assert.equal(answer.content[0].text, done.output)
  assert.match(done.output, /模拟摘录/)
  assert.equal(calls(app.dir).length, 2)
})

test('停止续写后仍能读回原成功分支，写者未核实时不再沿用原件', async t => {
  const app = await launch()
  t.after(app.close)
  const config = await prepare(app)
  const { id } = await app.request('/tasks', { goal: '查启动入口', ...config })
  const dispatch = (requestId: string, sourceRunId?: string, question?: string) =>
    app.request(`/tasks/${id}/runs`, { requestId, agentId: config.agentId, sourceRunId, question })
  const root = await dispatch('root')
  const done = await waitRun(app, root.id, r => r.status === 'succeeded')
  const file = sessionFile(app.dir, done.sessionId!)
  const original = readFileSync(file)
  const saved = handoff(app.dir, done.id)
  assert.ok(saved?.receipt)
  const leaf = JSON.parse(original.toString().trimEnd().split('\n').at(-1)!)
  assert.deepEqual([leaf.id, leaf.customType, leaf.data], [saved.sessionLeaf, 'switchboard.run', done.id])

  const follow = await dispatch('follow', done.id, '单独再核对 README.md')
  const part = await waitRun(app, follow.id, streaming)
  assert.equal(part.sessionMode, 'resume')
  assert.equal(part.sessionId, done.sessionId)
  await app.request(`/runs/${follow.id}/stop`, {})
  const stopped = await checkStopped(app, part)
  assert.equal(stopped.available, true)
  assert.deepEqual(readFileSync(file), original)
  const answer = messages(app.dir, done.sessionId!).at(-1)
  assert.equal(answer.stopReason, 'stop')
  assert.equal(answer.content[0].text, done.output)

  const next = await dispatch('after', done.id, '基于已完成版本核对 README.md')
  const rebuilt = await waitRun(app, next.id, r => r.status === 'succeeded')
  assert.equal(rebuilt.sessionMode, 'rebuild')
  assert.notEqual(rebuilt.sessionId, done.sessionId)
  assert.match(rebuilt.recovery!, /写入者状态未知.*重建/)
  const wire = calls(app.dir)
  assert.equal(wire.length, 3)
  assert.match(wire[1].input, /单独再核对/)
  assert.ok(wire[2].input.includes(done.output))
  assert.doesNotMatch(JSON.stringify(wire[2].messages), /单独再核对/)
  assert.deepEqual(handoff(app.dir, done.id), saved)
  assert.deepEqual(readFileSync(file), original)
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
