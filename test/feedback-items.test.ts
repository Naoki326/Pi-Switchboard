import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { calls } from './fixture.ts'
import { feedbackFixture } from './feedback-fixture.ts'
import { deliveries, runLabel, summarize } from '../web/work.ts'

const question = '调大字号\n图片预览\n历史折叠'
async function setup(t: TestContext, project = false) {
  const fixture = await feedbackFixture(t, project, '改善阅读体验', '核对阅读体验')
  const { agent, run, original, review } = fixture
  const member = await agent('青禾')
  const start = (body: object) => run(crypto.randomUUID(), body)
  const submit = (text = question) => start({ agentId: member.id, question: text, review, sourceRunId: original.id })
  return { ...fixture, start, submit }
}

test('独立作品换人补齐时同时提供原稿和阶段正文，只封存完整回应', async t => {
  const { app, root, original, review, run, agent, task } = await feedbackFixture(t, false, '分开交回稿件与说明', '编辑')
  const anchor = { runId: original.id, sectionId: 'opening', blockId: 'sentence' }
  const stage = await run('first', { sourceRunId: original.id, question: '换作清晨\n加上鸟鸣', review: { ...review, anchor } })
  assert.deepEqual(stage.feedback?.response?.items?.map(i => i.status), ['verified', 'pending'])
  assert.equal(runLabel(await task(), stage), '阶段成果')
  assert.equal((await app.request(`/runs/${stage.id}/report`)).hasArtifact, false)
  await app.request(root + '/inquiry', { runId: original.id, requestId: 'private', question: '前任私聊标记' })
  const next = await agent('青禾')
  const team = await app.request(root + '/team', { ownerAgentId: next.id, revision: review.ownerChangeId, participantIds: [] })
  const final = await run('second', { agentId: next.id, sourceRunId: stage.id, question: '补齐剩余项',
    review: { ...review, ownerChangeId: team.teamChanges.at(-1).id, remaining: true } })
  const { input, messages } = calls(app.dir).findLast(c => c.input.includes('补齐剩余项'))!
  assert.ok(!JSON.stringify(messages).includes('前任私聊标记'))
  assert.ok(input.includes('"text":"黄昏，雨停了。"'), '缺少原稿正文')
  assert.ok(input.includes('"text":"清晨，雨停了。"'), '缺少阶段稿正文')
  assert.deepEqual(final.feedback?.anchor, anchor)
  assert.deepEqual(final.feedback?.response?.items, [
    stage.feedback.response.items?.[0],
    { issue: '加上鸟鸣', status: 'verified', runId: final.id, evidence: '已核对本项' },
  ])
  const opening = (id: string) => app.request(`/runs/${id}/artifact/sections/opening`)
  assert.equal((await opening(original.id)).blocks[0].text, '黄昏，雨停了。')
  assert.equal((await opening(final.id)).blocks[0].text, '清晨，雨停了。传来鸟鸣。')
  assert.equal((await task()).acceptedAt, null)
})

test('阶段稿损坏时不派发补齐，也不用说明替代正文', async t => {
  const { app, original, review, run, task } = await feedbackFixture(t, false, '分开交回稿件与说明', '编辑')
  const stage = await run('first', { sourceRunId: original.id, question: '换作清晨\n加上鸟鸣', review })
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  db.prepare(`UPDATE artifact_drafts SET manifest=replace(manifest,'清晨','正午') WHERE runId=?`).run(stage.id)
  await assert.rejects(run('second', { sourceRunId: stage.id, question: '补齐剩余项', review: { ...review, remaining: true } }), /阶段稿/)
  assert.equal((await task()).runs.length, 2)
  assert.equal(calls(app.dir).length, 2)
})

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
  assert.equal(desk.closedAt, null)
  assert.equal(summarize(desk).phase, '需跟进')
  assert.match(summarize(desk).description, /青禾 提交了阶段稿，仍有 2 项待补/)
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
  assert.equal(desk.closedAt, null)
  assert.equal(summarize(desk).phase, '已交回')
  assert.doesNotMatch(summarize(desk).description, /阶段成果|阶段稿/)
  for (const gap of [{ documentGaps: 1 }, { overall: { items: [], requirements: [], reviewIds: [], checks: [], gaps: ['未核对'] } }]) {
    const partial = { ...desk, runs: [{ ...desk.runs[0], ...gap }, ...desk.runs.slice(1)] }
    assert.equal(runLabel(partial, partial.runs[0]), '阶段成果')
    assert.equal(summarize(partial).phase, '需跟进')
    assert.match(summarize(partial).description, /林深 提交了阶段稿，仍有缺口/)
  }
  assert.deepEqual(desk.runs[1].feedback, stage.feedback)
  assert.deepEqual(deliveries(desk).map(r => r.id), [final.id, stage.id, original.id])
})
