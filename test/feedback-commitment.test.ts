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

test('单条意见联调失败后，按阶段树复验原意见，另交成功的候选不能抵销欠项', async t => {
  const requirement = '导出表格'
  const { app, run, projectId, ownerChangeId, submit, requests } = await submissionLab(t, requirement)
  const { id: taskId } = await app.request('/tasks/1/children', { goal: '制作表头' })
  const child = await run({ taskId }, ['write', { path: 'table', content: '日期' }], submit)
  const checks = [{ requirement, evidence: '已读回文件' }]
  const owner = { transferId: ownerChangeId }
  const original = await run(owner, ['write', { path: 'intro', content: '初稿' }], ['conclude_overall', { checks }], submit)
  await run(owner, ['review_child', { runId: child.id, requirement, decision: 'full', content: '表头', purpose: '导出', evidence: '读回日期' }])
  const failed = await app.request('/tasks/1/candidates', { command: 'test ! -f table' })
  const stage = await run({ sourceRunId: original.id, question: '合入日期表头', review: { projectId, ownerChangeId, revision: original.revision } },
    ['conclude_overall', { checks, candidateId: failed.id }], ['deliver_feedback', { kind: 'revision', evidence: '交回表头' }],
    ['complete_task', { conclusion: '误以为完成' }])
  assert.equal(stage.submission?.kind, 'stage')
  assert.match(stage.submission.gaps.join(''), /联调尚未通过/)
  assert.equal(stage.feedback?.response?.items, undefined)
  assert.ok(!stage.completion)
  const passed = await app.request('/tasks/1/candidates', { command: 'grep 日期 table' })
  assert.equal(passed.verification.code, 0)
  const other = await run(owner, ['conclude_overall', { checks, candidateId: passed.id }], submit, ['complete_task', { conclusion: '另交' }])
  assert.equal(other.submission?.kind, 'formal')
  assert.ok(!other.completion)
  const index = requests.length
  const final = await run({ sourceRunId: stage.id, question: '补验', review: { projectId, ownerChangeId, revision: stage.revision, remaining: true } },
    ['conclude_overall', { checks, candidateId: passed.id }], ['deliver_feedback', { kind: 'revision', evidence: '已按表头复验' }],
    ['complete_task', { conclusion: '原意见已补齐' }])
  assert.match(JSON.stringify(requests[index].messages), /合入日期表头/)
  assert.equal(final.feedback?.id, stage.id)
  assert.equal(final.submission?.kind, 'formal')
  assert.equal(final.submission.versions.originalRunId, original.id)
  assert.equal(final.submission.versions.candidateId, passed.id)
  assert.equal(final.submission.versions.tree, stage.revision)
  assert.equal((await app.request('/tasks')).find((task: { id: number }) => task.id === 1).completion.runId, final.id)
})
