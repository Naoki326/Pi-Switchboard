import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import test from 'node:test'
import { submissionLab } from './submission-lab.ts'

test('文档被覆盖的阶段稿不写交付引用，同树再投和换人仍须补文档', async t => {
  const { app, dir, run, submit, ownerChangeId, transfer } = await submissionLab(t, '交回导出规则')
  const path = 'docs/export.md', excerpt = '只导出筛选结果'
  const stage = await run({ transferId: ownerChangeId }, ['write', { path, content: excerpt }],
    ['record_documentation', { decision: '保留筛选', scope: '导出', documents: [{ path, excerpt }] }],
    ['write', { path, content: '全部导出' }], submit)
  assert.equal(stage.submission?.kind, 'stage')
  assert.match(stage.submission.gaps.join(''), /摘录不符/)
  const repeat = await run({ question: '再交说明', sourceRunId: stage.id }, submit)
  assert.equal(repeat.revision, stage.revision)
  assert.equal(repeat.submission?.kind, 'stage')
  for (const current of [stage, repeat]) {
    assert.equal(current.deliveryCommit, undefined)
    const { changes } = await app.request(`/runs/${current.id}/report`)
    const refs = execFileSync('git', ['--git-dir=' + join(dir, 'development', changes.root), 'for-each-ref', `refs/deliveries/${current.id}`],
      { timeout: 5000, encoding: 'utf8' })
    assert.equal(refs, '')
  }
  const transferId = await transfer(2)
  const next = await run({ agentId: 2, transferId }, submit)
  assert.equal(next.revision, stage.revision)
  assert.equal(next.submission?.kind, 'stage')
  const fixed = await run({ agentId: 2, transferId }, ['write', { path, content: excerpt }], submit)
  assert.equal(fixed.submission?.kind, 'formal')
  assert.match(fixed.output, /最终交付已核实/)
})

test('换人只补第二项验证，沿用阶段树并回指原版', async t => {
  const { run, submit, projectId, ownerChangeId, transfer } = await submissionLab(t, '修改两项导出行为')
  const a = await run({}, ['write', { path: 'result', content: '旧' }], submit)
  const stage = await run({ sourceRunId: a.id, question: '改甲\n改乙', review: { projectId, ownerChangeId, revision: a.revision } },
    ['write', { path: 'result', content: '甲乙' }], ['deliver_feedback', { kind: 'revision', evidence: '只验证了甲', items: [
      { item: 1, status: 'verified', evidence: '甲已验' }, { item: 2, status: 'modified', evidence: '乙已改' },
    ] }])
  assert.equal(stage.submission?.kind, 'stage')
  assert.equal(stage.deliveryCommit, undefined)
  const next = await transfer(2)
  const final = await run({ agentId: 2, sourceRunId: stage.id, question: '补齐剩余项',
    review: { remaining: true, projectId, ownerChangeId: next, revision: stage.revision } }, ['read', { path: 'result' }],
    ['deliver_feedback', { kind: 'revision', evidence: '核对原样阶段树', items: [{ item: 2, status: 'verified', evidence: '乙已验' }] }])
  assert.equal(final.submission?.kind, 'formal')
  assert.equal(final.submission.versions.originalRunId, a.id)
  assert.equal(final.submission.versions.tree, stage.revision)
  assert.deepEqual(final.feedback?.response?.items, [stage.feedback?.response?.items?.[0],
    { issue: '改乙', status: 'verified', evidence: '乙已验', runId: final.id }])
})

test('整体意见核对明确选定的候选，失败的树不能有交付引用', async t => {
  const requirement = '合并实际交件'
  const { app, run, submit, projectId, ownerChangeId } = await submissionLab(t, requirement)
  const { id: taskId } = await app.request('/tasks/1/children', { goal: '制作表格' })
  const child = await run({ taskId }, ['write', { path: 'table', content: '甲乙' }], submit)
  const checks = [{ requirement, evidence: '读回表格' }]
  const first = await run({ transferId: ownerChangeId }, ['write', { path: 'intro', content: '初稿' }], ['conclude_overall', { checks }], submit)
  assert.equal(first.submission?.kind, 'formal')
  await run({ transferId: ownerChangeId }, ['review_child', { runId: child.id, requirement, decision: 'full', content: '表格', purpose: '演练', evidence: '按原稿读回' }])
  for (const command of ['test ! -f table', 'test -f table']) {
    const candidate = await app.request('/tasks/1/candidates', { command })
    assert.ok(candidate.tree)
    const result = await run({ sourceRunId: first.id, question: '请整合表格', review: { projectId, ownerChangeId, revision: first.revision } },
      ['conclude_overall', { checks, candidateId: candidate.id }], ['deliver_feedback', { kind: 'revision', evidence: '按指定候选核验' }])
    assert.equal(result.revision, candidate.tree)
    assert.ok(result.submission)
    assert.equal(result.submission.versions.tree, candidate.tree)
    assert.equal(result.submission.versions.candidateId, candidate.id)
    if (command.includes('!')) {
      assert.notEqual(candidate.verification.code, 0)
      assert.equal(result.submission.kind, 'stage')
      assert.equal(result.deliveryCommit, undefined)
    } else {
      assert.equal(candidate.verification.code, 0)
      assert.equal(result.submission.kind, 'formal')
    }
  }
})
