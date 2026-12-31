import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { artifactFor } from '../src/artifacts/routes.ts'
import { sha } from './artifact-baseline.ts'
import { codeId, patch, seed } from './artifact-fixture.ts'
import { launch } from './fixture.ts'

function seal(db: DatabaseSync, id: string, draft: object) {
  const manifest = JSON.stringify(draft)
  const digest = sha(manifest)
  db.prepare(`INSERT INTO artifacts SELECT r.id,r.taskId,r.cycle,r.executor,p.id,r.revision,?,?
    FROM runs r LEFT JOIN projects p ON p.path=r.cwd WHERE r.id=?`).run(manifest, digest, id)
  return digest
}

test('项目改注册后仍读原封存，不按当前项目、报告或其他交付替换', async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const section = { id: 'part', title: '章节', blocks: [{ id: 'p', kind: 'text', text: '封存原稿' }] }
  const summary = [{ text: '摘要', target: { sectionId: 'part' } }]
  const data = Buffer.from('<script>throw Error()</script>')
  const asset = { id: 'file', mediaType: 'text/html', caption: '示例', relation: 'work', digest: sha(data), byteLength: data.length }
  const folder = join(app.dir, 'artifacts', '1')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, asset.digest), data)
  db.prepare("INSERT INTO projects VALUES(1,'原项目',?)").run(app.project)
  const digest = seal(db, codeId, { formatVersion: 1, title: '作品', sections: [section], assets: [asset], summary })
  db.prepare('INSERT INTO artifact_assets VALUES(?,?,?)').run(codeId, asset.id, asset.digest)
  db.prepare('UPDATE projects SET path=? WHERE id=1').run(app.second)
  db.prepare("INSERT INTO projects VALUES(2,'重用旧路径',?)").run(app.project)
  db.exec('UPDATE tasks SET projectId=2 WHERE id=1')
  assert.equal(artifactFor(db, codeId)?.projectId, 1)
  const path = `/runs/${codeId}/artifact`
  const get = (suffix: string) => fetch(app.url + '/api' + path + suffix)
  assert.deepEqual(await app.request(path), { runId: codeId, taskId: 1, kind: 'snapshot', digest, title: '作品',
    sections: [{ id: 'part', title: '章节' }], assets: [asset] })
  assert.deepEqual(await app.request(path + '/hints'), { summary })
  assert.deepEqual(await app.request(path + '/sections/part?taskId=1&digest=' + digest), section)
  for (const suffix of ['?taskId=2', '/sections/part?taskId=2', '/assets/file?taskId=2', '/assets/none', '/sections/none']) {
    assert.equal((await get(suffix)).status, 404)
  }
  assert.equal((await get('/sections/part?digest=wrong')).status, 412)
  const file = await get('/assets/file')
  assert.equal(file.headers.get('content-type'), 'application/octet-stream')
  assert.equal(file.headers.get('content-disposition'), 'attachment')
  assert.equal(file.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), data)
  writeFileSync(join(folder, asset.digest), Buffer.alloc(data.length))
  assert.equal((await get('/assets/file')).status, 409)
  assert.deepEqual(await app.request(path + '/sections/part'), section)
  writeFileSync(join(folder, asset.digest), data)
  assert.equal((await get('/assets/file')).status, 200)
  db.exec('UPDATE artifacts SET taskId=2')
  assert.equal((await get('')).status, 409)
  db.exec("UPDATE artifacts SET taskId=1,manifest='{}'")
  assert.equal((await get('')).status, 409)
  const report = await app.request(`/runs/${codeId}/report`)
  assert.equal(report.hasArtifact, true)
  assert.equal(report.changes.patch, patch)
  assert.equal(report.events.length, 2)
  assert.match(report.output, /交付说明/)
})

test('只读正式交付，退回和旧周期保留，分工、阶段和失败不算作品', async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  db.exec("UPDATE tasks SET cycle=1; UPDATE runs SET rejectedAt='then' WHERE id='report'")
  const url = app.url + '/api/runs/report/artifact'
  assert.equal((await fetch(url)).status, 200)
  for (const change of ["status='failed'", "parentRunId='team'", 'agentId=NULL', "nextStep='wait'", "feedback='{}'"]) {
    db.exec(`BEGIN; UPDATE runs SET ${change} WHERE id='report'`)
    assert.equal(artifactFor(db, 'report'), undefined)
    db.exec('ROLLBACK')
  }
  db.exec("INSERT INTO delivery_documentation VALUES('report','[]',1)")
  assert.equal((await fetch(url)).status, 404)
  assert.equal((await app.request('/runs/report/report')).hasArtifact, false)
})
