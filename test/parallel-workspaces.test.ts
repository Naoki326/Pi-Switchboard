import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Task } from '../src/model.ts'
import { launch, prepare, waitRun } from './fixture.ts'

test('同一 Agent 并行三次分工，从同一快照分别覆盖或保留同一文件', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId, projectId } = await prepare(app)
  const member = await app.request('/agents', { name: '青禾', role: '验证', model: 'scout', provider: 'lab' })
  await app.request('/tasks', { goal: '并行副本回环', projectId })
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const first = await app.request('/tasks/1/runs', { agentId, requestId: 'parallel', transferId: team.teamChanges[0].id })
  await waitRun(app, first.id, r => r.status === 'succeeded', 60000)
  const deadline = Date.now() + 60000
  let task: Task
  do {
    ;[task] = await app.request('/tasks')
    if (task.runs.length > 1 && task.runs[0].status !== 'running') break
    await delay(100)
  } while (Date.now() < deadline)
  assert.ok(task.runs.at(-1)!.revision)
  assert.equal(task.reviews.length, 3)
  assert.equal(new Set(task.reviews.map(r => r.id)).size, 3)
  for (const run of task.reviews) {
    assert.equal(run.parentRunId, first.id)
    assert.equal(run.agentId, member.id)
    assert.equal(run.status, 'succeeded', run.error ?? '')
    assert.equal(run.revision, task.runs.at(-1)!.revision)
  }
  assert.deepEqual(task.reviews.map(r => r.output.trim()).sort(), ['A', 'B', 'base'])
  const final = task.runs[0]
  assert.equal(final.output.trim(), 'base')
  assert.equal(final.revision, task.runs.at(-1)!.revision)
  // The owner hands back the unchanged intermediate snapshot for the first time.
  const { changes } = await app.request(`/runs/${final.id}/report`)
  const store = join(app.dir, 'development', changes.root)
  assert.ok(final.deliveryCommit)
  const parent = execFileSync('git', ['--git-dir=' + store, 'rev-parse', `${final.deliveryCommit}^1^{tree}`], { encoding: 'utf8' })
  assert.equal(parent.trim(), changes.base)
  await assert.rejects(readFile(join(app.project, 'parallel.txt')), { code: 'ENOENT' })
})
