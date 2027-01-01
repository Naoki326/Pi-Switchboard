import assert from 'node:assert/strict'
import test from 'node:test'
import { submissionLab } from './submission-lab.ts'
import { waitRun } from './fixture.ts'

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

test('退回唯一完整代码回应，只有明确返修原号才结清，旧版和原退回原因不变', async t => {
  const { app, run, submit, projectId, ownerChangeId, requests } = await submissionLab(t, '核对订单导出')
  const a = await run({}, ['write', { path: 'result', content: '原始' }], submit)
  const review = { ownerChangeId, projectId, revision: a.revision }
  const b = await run({ sourceRunId: a.id, question: '补齐订单号', review }, ['write', { path: 'result', content: '001' }],
    ['deliver_feedback', { kind: 'revision', evidence: '补了第一行' }])
  assert.equal(b.submission?.kind, 'formal')
  const repair = { sourceRunId: b.id, question: '按原意见返修', review: { ...review, revision: b.revision, remaining: true } }
  const start = () => app.request('/tasks/1/runs', { ...repair, requestId: crypto.randomUUID(), agentId: 1 })
  await assert.rejects(start(), /补齐/)
  const { rejectedAt } = await app.request('/tasks/1/reject', { runId: b.id, revision: b.revision, reason: '缺第二行订单号' })
  const other = await run({ transferId: ownerChangeId }, submit, ['complete_task', { conclusion: '另交不能替代返修' }])
  assert.equal(other.submission?.kind, 'formal')
  assert.ok(!other.completion)
  const index = requests.length
  const fixed = await run(repair, ['write', { path: 'result', content: '001\n002' }],
    ['deliver_feedback', { kind: 'revision', evidence: '两行都有订单号' }], ['complete_task', { conclusion: '已复核两行' }])
  const prompt = JSON.stringify(requests[index].messages.at(-1))
  assert.match(prompt, /补齐订单号/)
  assert.match(prompt, /缺第二行订单号/)
  assert.equal(fixed.feedback?.id, b.id)
  assert.equal(fixed.sourceRunId, b.id)
  assert.equal(fixed.submission?.versions.originalRunId, a.id)
  assert.notEqual(fixed.revision, b.revision)
  const [task] = await app.request('/tasks')
  assert.equal(task.completion.runId, fixed.id)
  assert.equal(task.runs.find((r: { id: string }) => r.id === b.id).rejectedAt, rejectedAt)
})

test('未交完整建议时本人沿原号接续，明确补交前不能验收另一条完整报告', async t => {
  const { app, run, submit, projectId, ownerChangeId, replies } = await submissionLab(t, '是否保留标题')
  const original = await run({}, submit)
  const source = { sourceRunId: original.id, review: { projectId, ownerChangeId, revision: original.revision } }
  const suggestion = { kind: 'unchanged', evidence: '标题含日期', recommendation: '保留' }
  const missing = await run({ ...source, question: '评估标题影响' }, ['deliver_feedback', suggestion])
  assert.equal(missing.feedback?.response, undefined)
  const other = await run({ ...source, question: '核实日期' }, ['deliver_feedback', { ...suggestion, impact: '可按日定位' }])
  assert.equal(other.submission?.kind, 'formal')
  const accept = () => app.request('/tasks/1/accept', { runId: other.id, revision: other.revision })
  await assert.rejects(accept(), /未回应的正式意见/)
  replies.push(['deliver_feedback', { ...suggestion, impact: '移除标题会丢失日期' }], '标题已复核')
  const { id } = await app.request(`/runs/${missing.id}/retry`, { requestId: 'same-opinion', ownerChangeId })
  const fixed = await waitRun(app, id, r => r.status === 'succeeded')
  assert.equal(fixed.feedback?.id, missing.id)
  assert.equal(fixed.submission?.kind, 'formal')
  assert.equal((await accept()).acceptedRunId, other.id)
})
