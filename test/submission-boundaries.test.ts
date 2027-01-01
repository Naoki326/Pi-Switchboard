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
