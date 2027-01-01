import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { calls, launch, prepare, waitRun } from './fixture.ts'

type App = Awaited<ReturnType<typeof launch>>

async function setup(app: App, sample = '可独立检查') {
  const { projectId } = await prepare(app)
  await app.request('/tasks', { goal: '制作动画', projectId })
  for (const goal of [sample, '隔离发布演练：启用B']) await app.request('/tasks/1/children', { goal })
  await app.request('/tasks/3/team', { ownerAgentId: 1, revision: 0, participantIds: [] })
  const deliver = async (task: number) => {
    const { id } = await app.request(`/tasks/${task}/runs`, { requestId: crypto.randomUUID(), agentId: 1 })
    return waitRun(app, id, r => r.status === 'succeeded')
  }
  const read = async (id: number) => (await app.request('/tasks')).find((task: { id: number }) => task.id === id)
  const arrange = async () => {
    const plan = await app.request('/tasks/1/dependencies', { target: 3, requestId: 'film', agentId: 1,
      step: '正片', action: '按选定样片制作', inputs: [{ source: 2, kind: 'selection' }] })
    return () => app.request('/tasks/3/dependencies', { op: 'choose', planId: plan.id, inputIndex: 0,
      runId: a.id, submissionId: a.submission!.id })
  }
  const a = await deliver(2)
  assert.equal(a.submission?.kind, 'formal')
  assert.equal(a.revision, null)
  assert.ok(a.submission.versions.tree)
  return { a, deliver, read, arrange }
}

test('选定零差异正式交付甲，从甲的源码另开副本，不续目标后来乙的会话', async t => {
  const app = await launch()
  t.after(app.close)
  const path = join(app.project, 'scene.txt')
  writeFileSync(path, '甲')
  const { a, deliver, read, arrange } = await setup(app)
  writeFileSync(path, '乙')
  const b = await deliver(3)
  assert.ok(b.revision)
  const choose = await arrange()
  await choose()
  const plan = (await read(3)).dependencies[0]
  assert.ok(plan.runId, plan.error)
  const film = await waitRun(app, plan.runId, r => r.status === 'succeeded')
  assert.equal(film.sessionFrom, null)
  const input = calls(app.dir).at(-1)!.input
  assert.ok(!input.includes(`从指定交付 ${b.id}`))
  assert.ok(input.includes(`接续版本：${a.submission!.versions.tree}`))
  assert.equal(execFileSync('git', ['--git-dir=' + join(app.dir, 'development', film.id), 'show', `${film.revision}:scene.txt`],
    { encoding: 'utf8', timeout: 5000 }), '甲')
  assert.equal((await read(2)).acceptedAt, null)
  assert.equal(a.deliveryCommit, null)
})
