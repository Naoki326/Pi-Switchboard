import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { historicalDeliveries } from './historical-deliveries.ts'
import { bindRun } from './project-resource-fixture.ts'
import { revision } from './artifact-fixture.ts'
import { prepare, type launch } from './fixture.ts'

type Request = Awaited<ReturnType<typeof launch>>['request']

export async function progress(request: Request, taskId: number, runId?: string) {
  const { id } = await request('/mail', { agentId: 1, requestId: crypto.randomUUID(),
    question: `工作 #${taskId} 核对现行工作 task_get ${taskId}${runId ? ' ' + runId : ''}` })
  await request(`/mail/${id}/wake`, {})
  for (let i = 0; i < 400; i++) {
    const reply = (await request('/mail')).find((m: { id: number }) => m.id === id)
    if (reply.status === 'succeeded') return JSON.parse(JSON.parse(reply.answer).content[0].text)
    assert.equal(reply.status, 'running', reply.error)
    await delay(50)
  }
  throw Error('未收到进度查询回信')
}

export async function choices(app: Awaited<ReturnType<typeof launch>>) {
  const { request } = app
  const { projectId } = await prepare(app)
  const goal = '确认导出格式'
  await request('/tasks', { goal, projectId })
  await request('/tasks/1/children', { goal: '比较格式' })
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  function deliver(report: string, second: number) {
    const id = crypto.randomUUID()
    db.prepare(`INSERT INTO runs(id, requestId, taskId, executor, agentId, startedAt, endedAt, status, output, access, revision, cwd)
      VALUES (?,?,2,'北辰',1,?,?,'succeeded',?,'develop',?,?)`).run(id, id, new Date(0).toISOString(),
        new Date(second * 1000).toISOString(), report, revision.tree, app.project)
    db.prepare('INSERT INTO revisions VALUES(?,?)').run(id, JSON.stringify({ ...revision, root: id }))
    bindRun(db, id, projectId)
    historicalDeliveries(db, [id])
    return id
  }
  try {
    db.exec('BEGIN')
    const reading = deliver('初稿', 1), adopted = deliver('复核旧模板', 2)
    db.exec('COMMIT')
    const review = await request('/tasks/1/child-review', { requirement: goal, runId: adopted, decision: 'part',
      content: '模板说明', purpose: '核对字段', evidence: '父任务内部记录' })
    db.exec('BEGIN')
    const latest = deliver('最后交回', 4), accepted = deliver('用户选定', 3)
    db.exec('COMMIT')
    await request('/tasks/2/accept', { runId: accepted, revision: revision.tree })
    return { reading, adopted, accepted, latest, reviewId: review.id }
  } finally { db.close() }
}
