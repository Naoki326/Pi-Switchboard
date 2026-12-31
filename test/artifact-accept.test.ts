import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { contentDigest } from '../src/artifacts/store.ts'
import { assignOwner, codeId, seed } from './artifact-fixture.ts'
import { calls, launch, waitRun } from './fixture.ts'
import { progress } from './delivery-fixture.ts'

async function setup(t: TestContext) {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const owner = await assignOwner(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const asset = { id: 'sample', caption: '样本原件', mediaType: 'text/plain', relation: 'work', byteLength: 3, digest: contentDigest('abc') }
  const folder = join(app.dir, 'artifacts', '1')
  mkdirSync(folder, { recursive: true })
  const file = join(folder, asset.digest)
  writeFileSync(file, 'abc')
  db.exec("UPDATE runs SET output='单独的交付说明' WHERE id='report'")
  for (const [runId, text] of [['report', '指定初稿的独立正文'], [codeId, '未选新版的独立正文']]) {
    const manifest = JSON.stringify({ formatVersion: 1, title: '归集记录', assets: [asset], sections: [
      { id: 's', title: '正文', blocks: [{ id: 'line', kind: 'text', text }, { id: 'file', kind: 'file', name: 'sample.txt', assetId: asset.id }] },
    ] })
    db.prepare('INSERT INTO artifact_deliveries VALUES(?)').run(runId)
    db.prepare('INSERT INTO artifacts SELECT id,taskId,cycle,executor,NULL,revision,?,? FROM runs WHERE id=?')
      .run(manifest, contentDigest(manifest), runId)
    db.prepare('INSERT INTO artifact_assets VALUES(?,?,?)').run(runId, asset.id, asset.digest)
  }
  return { app, owner, db, file, asset }
}

test('私聊验收拒绝损坏的封存原件与错误引用，恢复后重放原回执', async t => {
  const { app, db, file, asset } = await setup(t)
  await progress(app.request, 1)
  const [{ id, agentId }] = await app.request('/mail')
  const path = `/mail/${id}/work/1`
  const { stamp } = await app.request(path)
  const accept = (runId = 'report') => app.request(path, { agentId, stamp, command: { action: 'accept', runId, revision: null } })
  writeFileSync(file, 'bad')
  await assert.rejects(accept(), /封存作品/)
  writeFileSync(file, 'abc')
  db.exec("UPDATE artifact_assets SET digest='bad' WHERE runId='report'")
  await assert.rejects(accept(), /缺少资源/)
  assert.equal(db.prepare('SELECT count(*) n FROM acceptances').get()!.n, 0)
  db.prepare("UPDATE artifact_assets SET digest=? WHERE runId='report'").run(asset.digest)
  db.exec(`CREATE TRIGGER fail_receipt BEFORE UPDATE OF work ON mail BEGIN SELECT RAISE(ABORT,'回执写入失败'); END`)
  await assert.rejects(accept(), /回执写入失败/)
  assert.equal(db.prepare('SELECT count(*) n FROM acceptance_checks').get()!.n, 0)
  assert.equal(db.prepare('SELECT acceptedAt FROM tasks WHERE id=1').get()!.acceptedAt, null)
  db.exec('DROP TRIGGER fail_receipt')
  const [receipt, replay] = await Promise.all([accept(), accept()])
  assert.deepEqual(receipt, replay)
  writeFileSync(file, 'bad')
  const { id: acceptanceId, acceptedAt } = db.prepare('SELECT id,acceptedAt FROM acceptances WHERE taskId=1').get()!
  assert.equal((await app.request('/tasks/1/accept', { runId: 'report' })).acceptedAt, acceptedAt)
  await app.request('/tasks/1/after-accept', { action: 'reopen', acceptanceId, requestId: 'open' })
  await assert.rejects(accept('team'), /已提交/)
  assert.deepEqual(await accept(), receipt)
  assert.deepEqual(db.prepare('SELECT runId FROM acceptances JOIN acceptance_checks ON acceptanceId=id').all().map(r => r.runId), ['report'])
})

test('私聊旧报告沿用原验收，现行要求变更后旧卡不能提交', async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  await progress(app.request, 1)
  const [{ id, agentId }] = await app.request('/mail')
  const path = `/mail/${id}/work/1`
  const { stamp } = await app.request(path)
  const command = { action: 'accept', runId: 'report', revision: null }
  await app.request('/tasks/1/requirements', { key: '1:0', decision: 0, text: '重新核对旧报告' })
  await assert.rejects(app.request(path, { agentId, stamp, command }), /已变化/)
  const updated = await app.request(path)
  await app.request(path, { agentId, stamp: updated.stamp, command })
  const { task } = await app.request(path)
  assert.equal(task.acceptedRunId, 'report')
  assert.equal(task.acceptances[0].checks[0].text, '重新核对旧报告')
})

for (const action of ['continue', 'reopen']) test(`验收后 ${action} 由另一位负责人接收所选作品而非新版`, async t => {
  const { app, owner, db } = await setup(t)
  await app.request('/tasks/1/accept', { runId: 'report', latestRunId: codeId })
  const task = (await app.request('/tasks')).find((r: { id: number }) => r.id === 1)
  const transferId = task.teamChanges[0].id
  const after = () => app.request('/tasks/1/after-accept', { action, acceptanceId: task.acceptances[0].id,
    requestId: 'after', ...action === 'continue' ? { text: '核实原件', projectId: null, transferId } : {} })
  if (action === 'continue') {
    const { digest } = db.prepare("SELECT digest FROM artifacts WHERE runId='report'").get()!
    db.exec("UPDATE artifacts SET digest='bad' WHERE runId='report'")
    await assert.rejects(after(), /封存作品/)
    assert.equal(db.prepare('SELECT acceptedRunId FROM tasks WHERE id=1').get()!.acceptedRunId, 'report')
    assert.deepEqual(calls(app.dir), [])
    db.prepare("UPDATE artifacts SET digest=? WHERE runId='report'").run(digest)
  }
  const result = await after()
  assert.deepEqual(await after(), result)
  const { id } = action === 'continue' ? result : await app.request('/tasks/1/runs', {
    agentId: owner.id, transferId, autonomous: false, consultantIds: [], requestId: 'start' })
  const run = await waitRun(app, id, r => r.status === 'succeeded')
  assert.equal(run.agentId, owner.id)
  const { input } = calls(app.dir)[0]
  assert.match(input, /单独的交付说明/)
  assert.match(input, /指定初稿的独立正文/)
  assert.match(input, /样本原件/)
  assert.doesNotMatch(input, /未选新版的独立正文/)
})
