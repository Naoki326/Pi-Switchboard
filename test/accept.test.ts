import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { contentDigest } from '../src/artifacts/store.ts'
import { requirementVersions } from '../src/requirement-checks.ts'
import { codeId, seed } from './artifact-fixture.ts'
import { launch, waitRun, calls, prepare } from './fixture.ts'

test('补充携带目标、原成果和要求，人工验收后归档重启仍能复核', async t => {
  const app = await launch()
  t.after(app.close)
  const goal = '阅读 README.md'
  const question = '请补充核对 src/start.ts'
  const config = await prepare(app)
  await app.request('/tasks', { goal, ...config })
  const path = '/tasks/1/runs'
  const first = await app.request(path, { requestId: 'first', agentId: config.agentId })
  const one = await waitRun(app, first.id, r => r.status === 'succeeded')
  await app.request('/agents/' + config.agentId, { name: '已改名', role: '新职责', provider: 'lab', model: 'review' })
  const reviewer = await app.request('/agents', { name: '青禾', role: '调查边界', provider: 'lab', model: 'scout' })
  const body = { requestId: 'more', question, agentId: reviewer.id, sourceRunId: first.id }
  await assert.rejects(app.request(path, { ...body, sourceRunId: 'missing' }), /成果/)
  const second = await app.request(path, body)
  assert.notEqual(first.id, second.id)
  const two = await waitRun(app, second.id, r => r.status === 'succeeded')
  assert.equal(two.question, question)
  assert.equal(two.sourceRunId, one.id)
  assert.equal(two.executor, '青禾')
  assert.notEqual(one.sessionId, two.sessionId)
  assert.match(two.output, /loadOrders/)
  assert.match(one.output, /订单看板/)
  const [original, followUp] = calls(app.dir)
  assert.ok(original.input.includes(goal))
  assert.ok(followUp.input.includes(goal))
  assert.ok(followUp.input.includes(one.output))
  assert.ok(followUp.input.includes(question))
  const [pending] = await app.request('/tasks')
  assert.equal(pending.acceptedAt, null)
  await assert.rejects(app.request('/tasks/1/accept', { runId: 'missing' }), /成果/)
  await app.request('/tasks/1/accept', { runId: two.id })
  const [accepted] = await app.request('/tasks')
  assert.ok(accepted.acceptedAt)
  assert.equal(accepted.acceptedRunId, two.id)
  await app.request('/tasks/1/accept', { runId: two.id })
  await assert.rejects(app.request('/tasks/1/accept', { runId: one.id }), /已验收/)
  await app.request('/tasks/1/archive', { archived: true })
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  assert.equal((await next.request(path, body)).id, second.id)
  await assert.rejects(next.request(path, { requestId: 'late' }), /已验收/)
  const [record] = await next.request('/tasks')
  assert.equal(record.acceptedAt, accepted.acceptedAt)
  assert.ok(record.archivedAt)
  assert.equal(record.owner, '我')
  assert.deepEqual(record.runs, [two, one])
  assert.equal(calls(app.dir).length, 2)
})

test('指定旧稿验收重检交付与要求，拒绝损坏作品，恢复后并发重放只留一份核对', async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const accept = (body: object) => app.request('/tasks/1/accept', body)
  const versions = async () => requirementVersions((await app.request('/tasks')).find((t: { id: number }) => t.id === 1).requirements)
  const body = { runId: 'report', latestRunId: codeId, versions: await versions() }
  await assert.rejects(accept({ ...body, latestRunId: 'report' }), /本轮/)
  for (const change of ["rejectedAt='now'", 'agentId=NULL', "status='running'", 'workRevision=1']) {
    db.exec(`UPDATE runs SET ${change} WHERE id='report'`)
    await assert.rejects(accept(body), /本轮/)
    db.exec("UPDATE runs SET rejectedAt=NULL,agentId=1,status='succeeded',workRevision=0 WHERE id='report'")
  }
  db.exec("INSERT INTO board(taskId,kind,author,runId,text,createdAt) VALUES(1,'question','方乔','team','范围？',datetime('now'))")
  await assert.rejects(accept(body), /本轮/)
  db.exec("UPDATE board SET answer='仅调查' WHERE kind='question'")
  await app.request('/tasks/1/requirements', { key: '1:0', decision: 0, text: '核对旧稿' })
  await assert.rejects(accept(body), /现行要求/)
  body.versions = await versions()
  db.exec("INSERT INTO artifact_deliveries VALUES('report')")
  await assert.rejects(accept(body), /封存作品/)
  const asset = { id: 'a', caption: '原件', mediaType: 'text/plain', relation: 'work', byteLength: 3, digest: contentDigest('abc') }
  const manifest = JSON.stringify({ formatVersion: 1, title: '正文', assets: [asset], sections: [
    { id: 's', title: '原件', blocks: [{ id: 'b', kind: 'file', assetId: 'a', name: 'a.txt' }] },
  ] })
  db.prepare(`INSERT INTO artifacts SELECT id,taskId,cycle,executor,NULL,revision,?,? FROM runs WHERE id='report'`)
    .run(manifest, contentDigest(manifest))
  await assert.rejects(accept(body), /封存作品/)
  const folder = join(app.dir, 'artifacts', '1')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, asset.digest), 'abc')
  await assert.rejects(accept(body), /缺少资源/)
  db.prepare("INSERT INTO artifact_assets VALUES('report','a',?)").run(asset.digest)
  assert.equal(db.prepare('SELECT count(*) n FROM acceptances').get()!.n, 0)
  const [first, replay] = await Promise.all([accept(body), accept(body)])
  assert.equal(first.acceptedRunId, 'report')
  assert.deepEqual(replay, first)
  const rows = db.prepare('SELECT runId,snapshot FROM acceptances a JOIN acceptance_checks c ON a.id=c.acceptanceId').all()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].runId, 'report')
  assert.equal(JSON.parse(String(rows[0].snapshot))[0].text, '核对旧稿')
  assert.deepEqual(calls(app.dir), [])
})
