import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Task } from '../src/model.ts'
import { submissionLab } from './submission-lab.ts'

for (const fix of [false, true]) test(`子项汇合后保留缺文档的阶段交付，自动补查一次${fix ? '核实后才结项' : '仍缺就停在阶段稿'}`, async t => {
  const requirement = '说明导出范围'
  const { app, ownerChangeId, submit, replies } = await submissionLab(t, requirement)
  const path = 'docs/export.md', excerpt = '只导出筛选结果'
  const checks = [{ requirement, evidence: '已查阅子项核对记录' }]
  const read = async (id: number): Promise<Task> => (await app.request('/tasks')).find((task: Task) => task.id === id)
  replies.push(['plan_work', { key: 'check', goal: '读取原始说明', criteria: '核实原件非空', ownerAgentId: 2, requirementKeys: [],
    program: { text: 'test -s README.md', verify: 'test -s README.md', submit: '原件存在', timeoutSeconds: 10, retries: 0 } }],
    ['manage_work', { planId: 1, action: 'file' }], ['manage_work', { planId: 1, action: 'start' }], '已派发',
    async () => ['review_child', { runId: (await read(2)).runs[0].id, requirement, decision: 'full', content: '原件非空', purpose: '整理说明', evidence: '核对结果' }],
    ['write', { path, content: excerpt }], ['record_documentation', { decision: '按筛选范围导出', scope: '订单', documents: [{ path, excerpt }] }],
    ['write', { path, content: '导出全部' }], ['conclude_overall', { checks }], submit, '交回阶段成果')
  if (fix) replies.push(['write', { path, content: excerpt }])
  replies.push(['conclude_overall', { checks }], submit, ['complete_task', { conclusion: '补查后已完成' }], '补查完毕')
  const first = await app.request('/tasks/1/runs', { agentId: 1, transferId: ownerChangeId, requestId: 'start' })
  const until = Date.now() + 30000
  let task = await read(1)
  while (task.runs.length < 3 || task.runs.some(r => r.status === 'running')) {
    const failed = task.runs.find(r => r.status === 'failed')
    if (failed || Date.now() >= until) assert.fail(failed?.error ?? JSON.stringify(task.runs.map(r => [r.status, r.output, r.nextStep])))
    await delay(60)
    task = await read(1)
  }
  assert.equal(task.runs.length, 3)
  const [last, stage, dispatch] = task.runs
  assert.equal(dispatch.id, first.id)
  assert.equal(dispatch.submission, undefined)
  assert.equal(stage.resumedFrom, dispatch.id)
  assert.equal(stage.submission?.kind, 'stage')
  assert.match(stage.submission.gaps.join(''), /摘录不符/)
  assert.match(stage.nextStep!, /补查/)
  assert.equal(last.resumedFrom, stage.id)
  assert.equal(last.submission?.kind, fix ? 'formal' : 'stage')
  assert.match(last.output, fix ? /最终交付已核实/ : /摘录不符/)
  assert.equal(last.nextStep, null)
  assert.equal(task.completion?.runId, fix ? last.id : undefined)
  if (!fix) assert.equal(last.supervision?.state, 'blocked')
})
