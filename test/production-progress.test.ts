import assert from 'node:assert/strict'
import test from 'node:test'
import type { Agent, RunSummary, Task } from '../src/model.ts'
import { progressOf } from '../src/progress.ts'
import { guild } from '../web/guild.ts'
import { changes, deliveries, runLabel, summarize } from '../web/work.ts'

const slot = { queued: true, busy: 4, limit: 4, lastProgressAt: '2026-12-21T17:05:30Z' }
function work(fields: Partial<RunSummary>): Task {
  const run = { id: 'first', executor: '北辰', agentId: 1, status: 'running', cycle: 0, workRevision: 7, startedAt: slot.lastProgressAt, ...fields } as RunSummary
  return { id: 1, cycle: 0, workRevision: 7, closedAt: null, startingRunId: null, board: [], consultations: [], reviews: [], runs: [run], teamChanges: [],
    participantIds: [], acceptances: [], owner: '北辰', ownerAgentId: 1, agentId: null, projectId: null,
    createdAt: slot.lastProgressAt, creator: '我', priority: '普通', goal: '联调', context: '', criteria: '',
    acceptedAt: null, acceptedRunId: null, archivedAt: null, canceledAt: null }
}
const agents = [{ id: 1, name: '北辰', role: '开发' }, { id: 2, name: '青禾', role: '复核' }] as Agent[]

test('无排位不猜顺序；只有取得工位才显示正在执行', () => {
  const task = work({ slot, access: 'develop' })
  const [run] = task.runs
  const member = () => guild({ agents, tasks: [task] }).members[0]
  assert.equal(runLabel(task, run), '排队中')
  assert.match(summarize(task).description, /北辰 排队中.*工位占用 4\/4.*最近活动/)
  assert.doesNotMatch(summarize(task).description, /第|正在执行|已收齐|%/)
  assert.equal(member().state, 'waiting')
  assert.equal(member().activities[0].label, '排队中')
  run.slot = { ...slot, queued: false, position: 2 }
  assert.match(progressOf(task).description, /正在执行.*工位占用 4\/4/)
  assert.doesNotMatch(progressOf(task).description, /排队|第 2 位/)
  assert.equal(member().state, 'working')
  delete run.slot
  assert.equal(progressOf(task).description, '北辰 正在执行')
})

test('已占工位但尚未获模型来源，不显示为执行中', () => {
  const task = work({ slot: { ...slot, queued: false }, modelQueued: true })
  assert.equal(runLabel(task, task.runs[0]), '排队中')
  assert.match(progressOf(task).description, /等待模型来源/)
  assert.equal(guild({ agents, tasks: [task] }).members[0].state, 'waiting')
})

test('分工仍在排队，负责人等回报；没有分工和信封的待接续轮次显示子任务下一步', () => {
  const task = work({ status: 'succeeded', nextStep: '合并候选并联调' })
  const [run] = task.runs
  const review = { ...run, status: 'running', id: 'review', executor: '青禾', agentId: 2, assignment: '核查版本',
    slot: { ...slot, position: 2 }, nextStep: null, parentRunId: run.id } satisfies RunSummary
  task.reviews.push(review)
  assert.match(progressOf(task).description, /正在等 青禾.*排队中.*第 2 位.*4\/4.*合并候选并联调/)
  assert.doesNotMatch(progressOf(task).description, /已收齐|正在执行|执行中/)
  assert.equal(guild({ agents, tasks: [task] }).members[1].state, 'waiting')
  task.reviews = []
  assert.equal(runLabel(task, run), '等待子任务')
  assert.match(progressOf(task).description, /等待子任务.*下一步：合并候选并联调/)
  assert.doesNotMatch(progressOf(task).description, /已收齐|正在执行/)
  assert.deepEqual(deliveries(task), [])
  task.runs.unshift({ ...run, id: 'next', status: 'running', slot, nextStep: null, resumedFrom: run.id })
  assert.match(progressOf(task).description, /排队中/)
  assert.doesNotMatch(progressOf(task).description, /等待子任务|已收齐|正在执行/)
})

test('故障只展示监督摘要，退避与阻塞有别；已接续不覆盖新交付或验收', () => {
  const task = work({ status: 'failed', error: '故障原文', output: '模型原文', lastActivity: '工具原文', endedAt: slot.lastProgressAt })
  const [run] = task.runs
  assert.match(progressOf(task).description, /执行失败.*尚未安排/)
  run.supervision = { state: 'retry', detail: '服务暂不可用', dueAt: slot.lastProgressAt }
  assert.equal(progressOf(task).phase, '进行中')
  assert.match(progressOf(task).description, /自动重试.*服务暂不可用.*预计/)
  assert.doesNotMatch(JSON.stringify([progressOf(task), changes(task)]), /原文|正在执行|尚未安排/)
  run.supervision = { state: 'waiting', detail: '等待服务恢复' }
  assert.match(progressOf(task).description, /等待服务恢复/)
  run.supervision = { state: 'blocked', detail: '无法确认是否送达' }
  assert.equal(progressOf(task).phase, '需跟进')
  assert.match(progressOf(task).description, /受阻.*无法确认是否送达/)
  assert.doesNotMatch(summarize(task).description, /原文|自动重试/)
  run.supervision = { state: 'resumed', detail: '已另开尝试' }
  task.runs.unshift({ ...run, id: 'next', status: 'running', retryOf: run.id, supervision: undefined })
  assert.match(progressOf(task).description, /已自动接续.*正在执行/)
  task.runs[0].status = 'succeeded'
  task.runs[0].submission = {
    id: 'next-report', kind: 'formal', submitter: '北辰', agentId: 1, ownerChangeId: null,
    taskRevision: '1:0@0', requirements: [{ key: '1:0', decision: 0, text: task.goal }],
    versions: { tree: 'a'.repeat(40) }, verification: ['核对联调版本'], gaps: [],
  }
  assert.equal(progressOf(task).phase, '已交回')
  assert.equal(summarize(task).phase, '已交回')
  task.separateAcceptance = true
  assert.deepEqual(progressOf(task), { phase: '待你选择', description: '按约定等待单独验收' })
  task.acceptedRunId = task.runs[0].id
  task.closedAt = task.acceptedAt = slot.lastProgressAt
  assert.equal(progressOf(task).phase, '已验收')
})
