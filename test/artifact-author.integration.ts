import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { feedbackFixture } from './feedback-fixture.ts'
import { snapshot } from '../src/artifacts/store.ts'
import { calls } from './fixture.ts'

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
