import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { calls, launch, waitRun } from './fixture.ts'
import type { Task } from '../src/model.ts'
import { deliveries, runLabel, summarize } from '../web/work.ts'

const question = '调大字号\n图片预览\n历史折叠'
async function setup(t: TestContext, project = false) {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const projectId = project ? (await request('/projects', { path: app.project })).id : null
  const agent = (name: string) => request('/agents', { name, role: '核对阅读体验', provider: 'lab', model: 'scout' })
  const lead = await agent('林深'), member = await agent('青禾')
  const { id } = await request('/tasks', { goal: '改善阅读体验', projectId })
  const root = `/tasks/${id}`
  const team = await request(root + '/team', { revision: 0, ownerAgentId: lead.id, participantIds: [] })
  const start = async (body: object) => {
    const { id } = await request(root + '/runs', { requestId: crypto.randomUUID(), agentId: lead.id, ...body })
    return waitRun(app, id, r => r.status === 'succeeded')
  }
  const original = await start({})
  const review = { ownerChangeId: team.teamChanges[0].id, projectId, revision: original.revision }
  const submit = (text = question) => start({ agentId: member.id, question: text, review, sourceRunId: original.id })
  const task = async (): Promise<Task> => (await request('/desk')).tasks[0]
  return { app, original, review, start, submit, task }
}

test('同一版代码逐项交回核查证据和下一步，负责人看到分项结果；未验证和受阻仍是缺口', async t => {
  const { app, original, submit, task } = await setup(t, true)
  const stage = await submit()
  assert.notEqual(stage.revision, original.revision)
  assert.equal(stage.feedback?.response?.kind, 'revision')
  assert.deepEqual(stage.feedback.response.items, [
    { issue: '调大字号', status: 'verified', evidence: '实测正文 18px', runId: stage.id },
    { issue: '图片预览', status: 'modified', evidence: '接入预览组件', next: '实机验证双击', runId: stage.id },
    { issue: '历史折叠', status: 'blocked', evidence: '缺历史样本', next: '补齐长列表样本', runId: stage.id },
  ])
  assert.equal(stage.feedback.checked, '已核对字号，另两项待补')
  assert.match(calls(app.dir).at(-1)!.input, /实测正文 18px.*实机验证双击.*补齐长列表样本/s)
  const desk = await task()
  assert.deepEqual(deliveries(desk).map(r => r.id), [stage.id, original.id])
  assert.equal(runLabel(desk, desk.runs[0]), '阶段成果')
  assert.match(summarize(desk).description, /仍有 2 项待补/)
})

test('同一行列举的问题有遗漏时，后续只补两项仍不能把未回应的第四项算作已解决', async t => {
  const { review, start, submit, task } = await setup(t)
  const stage = await submit('调大字号、图片预览、历史折叠、快捷键')
  const pending = { issue: '快捷键', status: 'pending' }
  assert.deepEqual(stage.feedback?.response?.items?.[3], pending)
  const next = await start({ sourceRunId: stage.id, review: { ...review, remaining: true }, question: '补齐剩余项' })
  assert.deepEqual(next.feedback?.response?.items?.[3], pending)
  assert.match(summarize(await task()).description, /仍有 1 项待补/)
})

test('从阶段版本补齐原意见，沿用之前核实项及版本；建议不改交由人判断，不覆盖首次交付', async t => {
  const { app, original, review, start, submit, task } = await setup(t)
  const stage = await submit()
  const final = await start({ sourceRunId: stage.id, review: { ...review, remaining: true }, question: '补齐剩余项' })
  assert.equal(final.sourceRunId, stage.id)
  assert.equal(final.feedback?.id, stage.id)
  const prompt = calls(app.dir).at(-1)!.input
  for (const text of [question, original.id, stage.id, '阅读方案第一版', '实机验证双击', '补齐长列表样本']) assert.ok(prompt.includes(text), text)
  assert.deepEqual(final.feedback.response?.items, [
    { issue: '调大字号', status: 'verified', evidence: '实测正文 18px', runId: stage.id },
    { issue: '图片预览', status: 'verified', evidence: '手机双击成功', runId: final.id },
    { issue: '历史折叠', status: 'unchanged', evidence: '核对百条历史', impact: '折叠会隐藏待办', recommendation: '保留展开', runId: final.id },
  ])
  const desk = await task()
  assert.equal(desk.acceptedAt, null)
  assert.equal(runLabel(desk, desk.runs[0]), '已交付')
  assert.deepEqual(desk.runs[1].feedback, stage.feedback)
  assert.deepEqual(deliveries(desk).map(r => r.id), [final.id, stage.id, original.id])
})
