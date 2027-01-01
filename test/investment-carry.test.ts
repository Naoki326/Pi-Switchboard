import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import test from 'node:test'
import type { Task } from '../src/model.ts'
import { calls, launch, waitRun } from './fixture.ts'

test('按答复继续原编辑沿用本轮设备声明，明确不用设备的编辑先完成', { timeout: 35000 }, async t => {
  const occupied = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let holdNext = false
  const app = await launch(undefined, {
    preload: new URL("data:text/javascript,process.env.SWITCHBOARD_SLOTS='2'"),
    async beforeReply() {
      if (!holdNext) return
      holdNext = false
      occupied.resolve()
      await release.promise
    },
  })
  t.after(async () => {
    release.resolve()
    await app.close()
    for (const dir of [app.dir, app.dir + '-samples']) rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const { request } = app
  for (const name of ['导演', '剪辑']) await request('/agents', { name, role: '制作', provider: 'lab', model: 'lead' })
  const parent = await request('/tasks', { goal: '安排调色' })
  const team = await request(`/tasks/${parent.id}/team`, { revision: 0, ownerAgentId: 1, participantIds: [] })
  const plan = await request(`/tasks/${parent.id}/runs`, { agentId: 1, transferId: team.teamChanges[0].id, consultantIds: [2], requestId: 'plan' })
  await waitRun(app, plan.id, r => r.status === 'succeeded')
  const [color]: Task[] = await request('/tasks')
  assert.equal(color.goal, '调色前确认样片')
  const project = await request('/projects', { path: app.project })
  const edit = await request('/tasks', { goal: '剪辑前确认样片', projectId: project.id })
  async function ask(taskId: number, exclusive: string[]) {
    const run = await request(`/tasks/${taskId}/runs`, { requestId: 'ask-' + taskId, agentId: 2, collaborate: true, exclusive })
    const origin = await waitRun(app, run.id, r => r.status === 'succeeded')
    assert.deepEqual(origin.exclusive, exclusive)
    const tasks: Task[] = await request('/tasks')
    const question = tasks.flatMap(t => t.board).find(e => e.runId === run.id && e.kind === 'question')!
    return (text: string) => request(`/board/${question.id}/answer`, { text, resume: true })
  }
  const withDevice = await ask(edit.id, ['调色台'])
  const withoutDevice = await ask(color.id, [])
  const other = await request('/tasks', { goal: '可独立检查其他影片' })
  holdNext = true
  const holder = await request(`/tasks/${other.id}/runs`, { requestId: 'hold', agentId: 1, exclusive: ['调色台'] })
  await occupied.promise
  const waiting = await withDevice('用样片甲继续剪辑')
  const free = await withoutDevice('先看样片乙')
  const pending = await waitRun(app, waiting.id, () => true)
  const preview = await waitRun(app, free.id, () => true)
  assert.deepEqual([pending.exclusive, preview.exclusive], [['调色台'], []])
  assert.equal(pending.slot?.queued, true)
  await waitRun(app, free.id, r => r.status === 'succeeded')
  assert.equal(calls(app.dir).some(c => c.input.includes('用样片甲继续剪辑')), false)
  release.resolve()
  await waitRun(app, holder.id, r => r.status === 'succeeded')
  await waitRun(app, waiting.id, r => r.status === 'succeeded')
  assert.equal(calls(app.dir).filter(c => c.input.includes('用样片甲继续剪辑')).length, 1)
  const report = await request(`/runs/${waiting.id}/report`)
  assert.deepEqual(report.changes.files, ['cut.txt'])
  assert.match(report.changes.patch, /\+用样片甲继续剪辑/)
})
