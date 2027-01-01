import assert from 'node:assert/strict'
import test from 'node:test'
import { submissionLab } from './submission-lab.ts'

for (const reassess of [false, true]) test(`从树甲改交树乙，${reassess ? '重新核对乙才能完成' : '不能沿用甲的完成判断'}`, async t => {
  const { app, run, projectId, ownerChangeId, submit } = await submissionLab(t, '核对导出结果')
  const original = await run({}, ['write', { path: 'result', content: '初稿' }], submit)
  const result = await run({ sourceRunId: original.id, question: '修正导出', review: { projectId, ownerChangeId, revision: original.revision } },
    ['write', { path: 'result', content: '甲' }], ['deliver_feedback', { kind: 'revision', evidence: '核对了甲' }],
    ['complete_task', { conclusion: '甲符合要求' }], ['write', { path: 'result', content: '乙' }],
    ['deliver_feedback', { kind: 'revision', evidence: '核对了乙' }],
    ...reassess ? [['complete_task', { conclusion: '乙符合要求' }] as [string, object]] : [])
  assert.equal(result.submission?.kind, 'formal')
  assert.match(result.feedback!.response!.evidence, /核对了乙/)
  const report = await app.request(`/runs/${result.id}/report`)
  assert.match(report.changes.patch, /\+乙/)
  const [task] = await app.request('/tasks')
  assert.equal(task.completion?.conclusion, reassess ? '乙符合要求' : undefined)
  assert.equal(!!task.closedAt, reassess)
})
