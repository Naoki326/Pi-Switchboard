import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { McpClient } from '@earendil-works/pi-mcp'
import { controlTransport } from '../src/control-mcp.ts'
import { taskTeam } from '../src/team.ts'
import { ownerFacts } from '../src/owner-facts.ts'
import { ownerOutcomes } from '../src/owner-outcomes.ts'
import { workRecords } from '../src/owner-records.ts'
import { serve, waitRun } from './fixture.ts'
import { submissionLab } from './submission-lab.ts'

async function control(t: TestContext, app: Awaited<ReturnType<typeof serve>>) {
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const client = new McpClient({ name: 'test', version: '1' })
  t.after(() => client.close())
  const unused = () => { throw Error('意外操作') }
  await client.connect(await controlTransport({ db, teams: taskTeam(db), actor: 1, kind: 'chat', taskIds: new Set([1]),
    signal: new AbortController().signal, post: (path, data) => app.request(path, data), transaction: unused,
    create: unused, trial: unused, repair: unused, abilities: unused,
    workInfo: { read: unused, brief: unused, search: unused, detail: unused } }, async () => {}))
  return async (name: string, data: Record<string, unknown>) => {
    const { content: [block], isError } = await client.callTool(name, data)
    assert.equal(block.type, 'text')
    if (isError) throw Error(block.text)
    return JSON.parse(block.text)
  }
}

test('旧视图中的阶段回应保留所读版，不能代替正式交付或被新验收', async t => {
  const { app, dir, run, submit, projectId, ownerChangeId } = await submissionLab(t, '旧意见')
  const a = await run({}, ['write', { path: 'result', content: '旧' }], submit)
  const stage = await run({ sourceRunId: a.id, question: '修改甲\n修改乙', review: { projectId, ownerChangeId, revision: a.revision } },
    ['write', { path: 'result', content: '甲' }], ['deliver_feedback', { kind: 'revision', evidence: '阶段', items: [
      { item: 1, status: 'verified', evidence: '甲' }, { item: 2, status: 'modified', evidence: '乙未核对' },
    ] }])
  assert.equal(stage.submission?.kind, 'stage')
  const live = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  try {
    const now = Date.now(), facts = ownerFacts(live, 1, now)
    const { deliveries } = ownerOutcomes(live, facts, now)
    assert.deepEqual(deliveries.map(d => [d.runId, d.status]), [[stage.id, 'stage'], [a.id, 'delivered']])
    const reports = workRecords(live, facts, deliveries, new Date(now).toISOString(), { kind: 'reports' })
    assert.ok(reports.some(r => r.ref === `run:${stage.id}` && r.kind === 'stage'))
  } finally { live.close() }
  await app.close()
  const db = new DatabaseSync(join(dir, 'board.sqlite'))
  db.exec(`DROP VIEW deliveries; DROP TABLE delivery_submissions;
    CREATE VIEW deliveries AS SELECT * FROM runs WHERE status='succeeded' AND parentRunId IS NULL
      AND nextStep IS NULL AND NOT EXISTS (SELECT 1 FROM board WHERE runId=runs.id AND kind='question')
      AND (feedback IS NULL OR json_extract(feedback,'$.response') IS NOT NULL)`)
  db.close()
  const next = await serve(dir, join(dir, 'pi-config'), true)
  t.after(next.close)
  const call = await control(t, next)
  assert.equal((await call('task_report', { sourceTaskId: 1 })).id, a.id)
  const selected = await call('task_report', { sourceTaskId: 1, runId: stage.id })
  assert.equal(selected.id, stage.id)
  assert.equal(selected.stage, true)
  const historical = (await next.request('/tasks'))[0].runs[0].submission
  assert.equal(historical.kind, 'historical')
  assert.match(historical.gaps.join(''), /乙/)
  await assert.rejects(next.request('/tasks/1/accept', { runId: stage.id, revision: stage.revision }), /尚有未回应的正式意见.*交付/)
})

test('重启恢复原版本标识，报告被截断时不换摘要也不返回截断正文', async t => {
  const { app, dir, run, submit } = await submissionLab(t, '恢复原件')
  const a = await run({}, submit), b = await run({}, submit)
  const ref = a.submission!.versions.document!, damaged = b.submission!.versions.document!
  await app.close()
  const db = new DatabaseSync(join(dir, 'board.sqlite'))
  db.prepare('DELETE FROM artifact_versions WHERE runId IN (?,?)').run(a.id, b.id)
  db.prepare("UPDATE runs SET output='交' WHERE id=?").run(b.id)
  db.close()
  const next = await serve(dir, join(dir, 'pi-config'), true)
  t.after(next.close)
  const read = (r: typeof ref) => next.request(`/artifacts/${r.artifactId}/versions/${r.versionId}`)
  assert.equal((await read(ref)).digest, ref.digest)
  await assert.rejects(read(damaged), /报告原件/)
  const call = await control(t, next)
  await assert.rejects(call('task_report', { sourceTaskId: 1, runId: b.id }), /报告原件/)
  await assert.rejects(next.request(`/runs/${b.id}/report`), /报告原件/)
})

test('task_followup 答疑即使误调提交也不交付，另交说明时才提供工具', async t => {
  const { app, run, submit, replies, requests } = await submissionLab(t, '画面时间')
  const a = await run({}, submit)
  const call = await control(t, app)
  for (const deliver of [false, true]) {
    replies.push(submit, '画面每秒更新')
    const { id } = await call('task_followup', { taskId: 1, sourceRunId: a.id, agentId: 1, consultantIds: [],
      question: deliver ? '请另交时间说明' : '小人何时会动', ...(deliver && { deliver: true }) })
    const result = await waitRun(app, id, r => r.status === 'succeeded')
    assert.equal(result.submission?.kind, deliver ? 'formal' : undefined)
    assert.equal(requests.at(-1)!.tools.some(tool => tool.function.name === 'submit_delivery'), deliver)
  }
})
