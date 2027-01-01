import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { calls, waitRun } from './fixture.ts'
import { progress } from './delivery-fixture.ts'
import { feedbackFixture } from './feedback-fixture.ts'
import { deliveries } from '../web/work.ts'

test('片段按原版取文，重放不能改段，执行和负责人核对不带私聊', async t => {
  const { app, original, review, agent, run, task, root } = await feedbackFixture(t, false, '分开交回稿件与说明', '编辑')
  const member = await agent('青禾')
  const newer = await run('other', { sourceRunId: original.id, question: '换作清晨' })
  await app.request(root + '/inquiry', { runId: original.id, requestId: 'private', question: '只在独立对话出现的标记' })
  const anchor = { runId: original.id, sectionId: 'opening', blockId: 'sentence',
    range: { kind: 'text', startLine: 1, endLine: 1 } }
  const question = ' 换作清晨，沿用说明\n保留标点  '
  const input = { sourceRunId: original.id, question, agentId: member.id, review: { ...review, anchor } }
  const send = (value: unknown) => app.request(root + '/runs', { ...input, requestId: 'once', review: { ...review, anchor: value } })
  await assert.rejects(send({ ...anchor, runId: newer.id }), /所选片段/)
  await assert.rejects(send({ ...anchor, range: { ...anchor.range, endLine: 2 } }), /所选片段/)
  const result = await run('once', input)
  assert.equal(result.question, question)
  assert.deepEqual(result.feedback?.anchor, anchor)
  assert.equal(result.feedback.checked, '两版时间已核对')
  assert.deepEqual(result.feedback.response?.items?.map(i => i.issue), ['换作清晨，沿用说明', '保留标点'])
  assert.equal((await send(anchor)).id, result.id)
  await assert.rejects(send({ ...anchor, range: undefined }), /片段不同/)
  await assert.rejects(send(undefined), /片段不同/)
  assert.equal((await task()).runs.length, 3)
  const prompts = calls(app.dir).filter(c => c.input.includes('原意见所选片段'))
  assert.equal(prompts.length, 2)
  for (const { input } of prompts) {
    assert.ok(input.includes('"excerpt":"黄昏，雨停了。"'))
    assert.ok(input.includes(original.id) && !input.includes(newer.id))
    assert.ok(!input.includes('只在独立对话出现的标记'))
  }
})

async function setup(t: TestContext, project = false) {
  const fixture = await feedbackFixture(t, project, '核对导出说明', '核对范围')
  const { run, lead, original, review } = fixture
  const submit = (question: string, agentId = lead.id, collaborate = true) =>
    run(question, { question, agentId, collaborate, sourceRunId: original.id, review })
  return { ...fixture, submit }
}

test('正式意见只安排一次；解释、普通补充和无关新版均不是这条意见的交付', async t => {
  const { app, root, task, run, original, submit } = await setup(t)
  const [a, b] = await Promise.all([submit('仅解释范围'), submit('仅解释范围')])
  assert.equal(a.id, b.id)
  assert.equal(a.sourceRunId, original.id)
  assert.equal(a.feedback?.owner, '林深')
  assert.equal(a.feedback?.ownerAgentId, original.agentId)
  assert.equal(a.feedback?.id, a.id)
  assert.equal(a.feedback?.response, undefined)
  assert.deepEqual(deliveries(await task()).map(r => r.id), [original.id])
  await assert.rejects(app.request(root + '/accept', { runId: a.id }), /尚有未回应的正式意见.*交付/)
  const answer = await run('answer', { sourceRunId: original.id, question: '仅解释范围' })
  assert.equal(answer.submission, undefined)
  assert.deepEqual(deliveries(await task()).map(r => r.id), [original.id])
  const other = await run('other', { sourceRunId: original.id, question: '另交范围说明' })
  assert.equal(other.feedback, undefined)
  assert.deepEqual(deliveries(await task()).map(r => r.id), [other.id, original.id])
  assert.equal((await task()).runs.find(r => r.id === a.id)?.feedback?.response, undefined)
})

test('缺少影响的建议仍欠原号，另提意见交回的完整报告也不能验收', async t => {
  const { app, root, task, submit } = await setup(t)
  const incomplete = await submit('缺少影响的建议')
  assert.equal(incomplete.feedback?.response, undefined)
  const other = await submit('评估是否保留筛选')
  assert.equal(other.submission?.kind, 'formal')
  assert.notEqual(other.feedback?.id, incomplete.feedback?.id)
  await assert.rejects(app.request(root + '/accept', { runId: other.id }), /尚有未回应的正式意见/)
  assert.equal((await task()).closedAt, null)
})

test('维持原状需要核查依据、影响和建议，报告本身不是验收；重开保留原验收', async t => {
  const { app, root, task, submit } = await setup(t)
  const report = await submit('评估是否保留筛选')
  assert.equal(report.feedback?.response?.kind, 'unchanged')
  assert.equal(report.submission?.versions.originalRunId, report.sourceRunId)
  assert.equal(report.submission?.kind, 'formal')
  assert.match(report.output, /核查依据：样本中只有两笔符合条件[\s\S]*影响：清空筛选会带出其他订单[\s\S]*建议：保留筛选/)
  assert.equal(report.revision, null)
  assert.equal((await task()).acceptedAt, null)
  await app.request(root + '/accept', { runId: report.id })
  const closed = await task()
  const [accepted] = closed.acceptances
  assert.equal(accepted.runId, report.id)
  assert.equal(closed.closedAt, accepted.acceptedAt)
  await assert.rejects(submit('继续修订'), /已验收/)
  const receipt = await app.request(root + '/after-accept', { action: 'reopen', acceptanceId: accepted.id, requestId: 'reopen' })
  const reopened = await task()
  assert.deepEqual(reopened.acceptances, [accepted])
  assert.equal(reopened.cycle, report.cycle)
  assert.equal(reopened.workRevision, receipt.entryId)
  assert.notEqual(reopened.workRevision, report.workRevision)
  assert.equal(reopened.closedAt, null)
  assert.equal(reopened.startingRunId, report.id)
  assert.deepEqual(reopened.runs, closed.runs)
  assert.equal(reopened.acceptedAt, null)
  assert.deepEqual(reopened.runs[0].feedback, report.feedback)
})

test('按所读树核实实际改动，不拿继承的差异冒充修改；仅退回不派发', async t => {
  const { app, root, original, submit, task } = await setup(t, true)
  assert.ok(original.revision)
  await app.request(root + '/reject', { runId: original.id, revision: original.revision, reason: '范围错误' })
  assert.equal((await task()).runs.length, 1)
  const explanation = await submit('仅解释范围')
  assert.equal(explanation.revision, original.revision)
  assert.equal(explanation.feedback?.response, undefined)
  const revised = await submit('修改导出范围')
  assert.notEqual(revised.revision, original.revision)
  assert.equal(revised.feedback?.response?.kind, 'revision')
  assert.ok(revised.feedback.response.evidence.includes(revised.revision!))
  const report = await app.request(`/runs/${revised.id}/report`)
  assert.match(report.changes.patch, /仅筛选结果/)
  assert.deepEqual(deliveries(await task()).map(r => r.id), [revised.id, original.id])
})

test('意见交回后换树或另添未核对文稿，都不能挂在原回应下', async t => {
  const { submit, task, original } = await setup(t, true)
  for (const question of ['意见交回后试改', '修改导出范围后追加文稿']) {
    const result = await submit(question)
    assert.notEqual(result.revision, original.revision)
    assert.equal(result.submission, undefined)
    assert.equal(result.feedback?.response, undefined)
    assert.match(result.feedback!.gap!, /重新/)
  }
  assert.deepEqual(deliveries(await task()).map(run => run.id), [original.id])
})

test('指定成员修订报告，负责人必须核对对应成果，核对不代用户验收', async t => {
  const { app, task, submit, original, agent } = await setup(t)
  const member = await agent('青禾')
  const pending = await submit('修订说明，核对未通过', member.id)
  assert.equal(pending.feedback?.response, undefined)
  assert.equal(pending.feedback?.gap, '仍缺筛选条件')
  const revised = await submit('修订说明并补上条件', member.id)
  assert.equal(revised.executor, '青禾')
  assert.equal(revised.feedback?.response?.kind, 'report')
  assert.equal(revised.feedback?.checked, '已逐句核对状态条件')
  assert.match(revised.output, /仅导出状态为已付款的两笔订单/)
  const desk = await task()
  assert.equal(desk.owner, '林深')
  assert.equal(desk.acceptedAt, null)
  assert.deepEqual(deliveries(desk).map(r => r.id), [revised.id, original.id])
  const check = desk.reviews.find(r => r.id === revised.feedback?.checkRunId)!
  assert.equal(check.parentRunId, revised.id)
  assert.equal(check.executor, '林深')
  const input = calls(app.dir).at(-1)!.input
  for (const expected of [original.id, revised.id, revised.question!, revised.output]) assert.ok(input.includes(expected))
})

test('对话卡正式补充只启动指定成员，明确请现任核对后交回，不重复派给成员', async t => {
  const { app, agent, lead, original, review, task } = await setup(t)
  const member = await agent('青禾')
  await progress(app.request, original.taskId, original.id)
  const [mail] = await app.request('/mail')
  const path = `/mail/${mail.id}/work/${original.taskId}`
  const { stamp } = await app.request(path)
  const command = { action: 'supplement', agentId: member.id, presetId: null, runId: original.id,
    revision: original.revision, text: '修订说明并补上条件' }
  const { runs: [id] } = await app.request(path, { stamp, agentId: mail.agentId, command })
  const result = await waitRun(app, id, r => r.status === 'succeeded')
  assert.equal(result.feedback?.response, undefined)
  assert.deepEqual(result.consultants, [])
  assert.equal((await task()).reviews.length, 0)
  const next = await app.request(`/runs/${id}/retry`, { requestId: 'check', ownerChangeId: review.ownerChangeId })
  const checked = await waitRun(app, next.id, r => r.status === 'succeeded')
  assert.equal(checked.agentId, lead.id)
  assert.equal(checked.feedback?.id, id)
  assert.equal(checked.feedback?.response?.kind, 'report')
  assert.deepEqual(checked.consultants, [])
  assert.match(calls(app.dir).at(-1)!.input, /仅导出状态为已付款的两笔订单/)
  assert.equal((await task()).acceptedAt, null)
})

test('单独执行的修订不越过原协作范围启动负责人模型，也不冒充已核对', async t => {
  const { submit, agent, task } = await setup(t)
  const member = await agent('青禾')
  const revised = await submit('修订说明并补上条件', member.id, false)
  assert.equal((await task()).reviews.length, 0)
  assert.equal(revised.feedback?.response, undefined)
  assert.match(revised.feedback?.gap ?? '', /待负责人核对/)
})
