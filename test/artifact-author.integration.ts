import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { feedbackFixture } from './feedback-fixture.ts'
import { snapshot } from '../src/artifacts/store.ts'
import { calls, waitRun } from './fixture.ts'

test('正式意见按指定原稿和成员交回稿核对，不按说明或最新交付判定', async t => {
  const { app, run, original, review, agent } = await feedbackFixture(t, false, '分开交回稿件与说明', '编辑')
  const member = await agent('青禾')
  const submit = (question: string) => run(question, { sourceRunId: original.id, review, question, agentId: member.id, collaborate: true })
  const other = await run('other', { sourceRunId: original.id, question: '换作清晨' })
  const revised = await submit('换作清晨，沿用说明')
  assert.equal(revised.feedback?.response?.kind, 'report')
  assert.equal(revised.feedback?.checked, '两版时间已核对')
  assert.equal(revised.output, original.output)
  const [author, owner] = calls(app.dir).slice(-2)
  assert.ok(author.input.includes('黄昏，雨停了。'))
  for (const expected of [original.id, revised.id, '黄昏，雨停了。', '清晨，雨停了。']) assert.ok(owner.input.includes(expected))
  assert.ok(!owner.input.includes(other.id))
  const section = await app.request(`/runs/${revised.id}/artifact/sections/opening`)
  assert.equal(section.blocks[0].text, '清晨，雨停了。')
})

test('同稿异说明、缺稿、正式交回后换稿或撤销均不交付，中断不封存', async t => {
  const { app, run, root, original, review, lead } = await feedbackFixture(t, false, '分开交回稿件与说明', '编辑')
  const input = { sourceRunId: original.id, review }
  for (const question of ['保留黄昏', '只换说明', '换作清晨，交回后换稿', '换作清晨，撤销报告']) {
    const result = await run(question, { ...input, question })
    assert.equal(result.feedback?.response, undefined, question)
    assert.equal((await app.request(`/runs/${result.id}/report`)).hasArtifact, false)
  }
  const { id } = await app.request(root + '/runs', { ...input, agentId: lead.id, requestId: 'interrupt', question: '换作清晨，交回后中断' })
  const failed = await waitRun(app, id, r => r.status === 'failed')
  assert.equal(failed.feedback?.response, undefined)
  const report = await app.request(`/runs/${id}/report`)
  assert.equal(report.hasArtifact, false)
  assert.ok(report.events.some((e: { tool: string; failed: number }) => e.tool === 'deliver_feedback' && !e.failed))
})

test('真实 Pi 工具、模拟模型：更正重交、正式回应和未交回意见分别处理', { timeout: 30000 }, async t => {
  const { app, run, original, review } = await feedbackFixture(t,false,'分开交回稿件与说明','编辑')
  const db = new DatabaseSync(join(app.dir,'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const next = await run('revision',{ sourceRunId: original.id, review, question: '换作清晨' })
  const pending = await run('pending',{ sourceRunId: original.id, review, question: '只做暂存' })
  assert.equal(next.feedback?.response?.kind, 'report')
  assert.equal(pending.feedback?.response, undefined)
  assert.equal(snapshot(db,pending.id), undefined)
  assert.equal(db.prepare('SELECT count(*) n FROM artifacts').get()!.n,2)
  assert.equal(db.prepare("SELECT count(*) n FROM run_actions WHERE label IN ('prepare_artifact','artifact_help')").get()!.n,0)
  for (const [id,version,output] of [[original.id,'黄昏','执行说明：已核对来源。'],[next.id,'清晨','修订说明：完整稿件已另交。']]) {
    const report = await app.request('/runs/' + id + '/report')
    assert.equal(report.output,output)
    const index = await app.request('/runs/' + id + '/artifact')
    assert.equal(index.kind,'snapshot')
    assert.equal(index.runId,id)
    const section = await app.request('/runs/' + id + '/artifact/sections/opening')
    assert.equal(section.blocks[0].text, version + '，雨停了。')
    const saved = snapshot(db,id)!
    assert.deepEqual(saved.draft.sections[0].blocks,[{ id: 'sentence',kind: 'text',text: version + '，雨停了。' }])
    const attempts = db.prepare("SELECT result,failed FROM activity WHERE tool='prepare_artifact' AND runId=? ORDER BY id").all(id)
    assert.equal(attempts.length,3)
    assert.equal(attempts[0].failed,1)
    assert.match(String(attempts[0].result),/formatVersion/)
    for (const a of attempts.slice(1)) assert.ok(!a.failed && String(a.result).includes(saved.digest))
  }
  assert.equal(calls(app.dir).length,3)
})
