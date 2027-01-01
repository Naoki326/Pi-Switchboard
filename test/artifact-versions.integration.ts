import assert from 'node:assert/strict'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { sha } from './artifact-baseline.ts'
import { join } from 'node:path'
import { constants, DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { body, oldLibrary } from './artifact-version-fixture.ts'
import { launch, serve, waitRun } from './fixture.ts'
import { checkBasis } from '../src/artifacts/store.ts'
import { listVersions, readVersion, type ArtifactVersion, type VersionRef } from '../src/artifacts/versions.ts'

const path = ({ artifactId, versionId }: VersionRef) => `/artifacts/${artifactId}/versions/${versionId}`

test('不建工作即可保存同名文稿，按作品和版本一起读，列表不带正文', { timeout: 20000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const save = (text: string) => app.request('/artifacts', { requestId: crypto.randomUUID(), title: '报价报告', text })
  const a = await save('甲 621 元\r\n')
  const b = await save('乙 591 元')
  assert.notEqual(a.artifactId, b.artifactId)
  assert.notEqual(a.versionId, b.versionId)
  const versions = await app.request('/artifacts')
  assert.equal(versions.length, 2)
  assert.doesNotMatch(JSON.stringify(versions), /621 元|591 元|manifest|draft/)
  assert.equal(a.author, '我')
  assert.equal(a.taskId, null)
  assert.equal((await app.request(path(a))).draft.sections[0].blocks[0].text, '甲 621 元\r\n')
  assert.equal((await app.request(path(b))).draft.sections[0].blocks[0].text, '乙 591 元')
  await assert.rejects(app.request(path({ ...a, versionId: b.versionId })), /版本/)
  const long = '明细'.repeat(20000)
  const report = await save(long)
  assert.equal(sha((await app.request(path(report))).draft.sections[0].blocks[0].text), sha(long))
  assert.deepEqual(await app.request('/tasks'), [])
})

test('并行候选都从指定原版派生，重启和重投不增版，同号异文拒绝', { timeout: 20000 }, async t => {
  const app = await launch()
  const title = '报价报告'
  const project = await app.request('/projects', { path: app.project })
  const initial = { requestId: 'start', title, text: '甲', projectId: project.id }
  const first = await app.request('/artifacts', initial)
  const parent = { artifactId: first.artifactId, versionId: first.versionId }
  const save = { requestId: 'a', title, text: '乙', parent }
  const [a, b, retry] = await Promise.all([save, { ...save, requestId: 'b', text: '丙' }, save]
    .map(input => app.request('/artifacts', input))).finally(app.close)
  const again = await launch(app.dir)
  t.after(again.close)
  assert.deepEqual(a, retry)
  assert.deepEqual(await again.request('/artifacts', save), a)
  assert.deepEqual(await again.request('/artifacts', initial), first)
  await assert.rejects(again.request('/artifacts', { ...save, text: '丁' }), /请求编号/)
  await assert.rejects(again.request('/artifacts', { ...save, requestId: 'x', parent: { versionId: a.versionId } }), /版本/)
  await assert.rejects(again.request('/artifacts', { ...save, requestId: 'x', projectId: null }), /项目/)
  assert.equal((await again.request('/artifacts')).length, 3)
  for (const v of [a, b]) {
    assert.equal(v.parentVersionId, first.versionId)
    assert.equal(v.artifactId, first.artifactId)
    assert.equal(v.projectId, project.id)
  }
  assert.notEqual(a.versionId, b.versionId)
  for (const [i, v] of [first, a, b].entries()) {
    assert.equal((await again.request(path(v))).draft.sections[0].blocks[0].text, ['甲', '乙', '丙'][i])
  }
  assert.deepEqual(await again.request('/tasks'), [])
})

test('主干旧库中断升级再打开，移走目录仍能按旧署名和原件逐一定位', { timeout: 40000 }, async t => {
  const { dir, project, digest } = await oldLibrary(t)
  renameSync(project, project + '-moved')
  const db = new DatabaseSync(join(dir, 'board.sqlite'))
  t.after(() => db.close())
  const runs = () => db.prepare('SELECT id,status,executor,output FROM runs ORDER BY id').all()
  const before = runs()
  const start = (preload?: URL) => serve(dir, join(dir, 'pi-config'), true, false, undefined, preload)
  await assert.rejects(start(new URL('./artifact-version-crash.ts', import.meta.url)).then(started => started.close()), /服务启动失败 83/)
  const app = await start()
  const versions: ArtifactVersion[] = await app.request('/artifacts').finally(app.close)
  const again = await start()
  t.after(again.close)
  assert.deepEqual(await again.request('/artifacts'), versions)
  assert.equal(versions.length, 4)
  const same = versions.filter(v => v.digest === digest)
  assert.equal(new Set(same.map(v => v.artifactId)).size, 2)
  assert.deepEqual(same.map(v => v.author).sort(), ['方乔', '陆明'])
  for (const version of versions) {
    const opened = await again.request(path(version))
    const original = await again.request(`/runs/${version.runId}/artifact`)
    assert.equal(opened.digest, original.digest)
    assert.equal(opened.parentVersionId, null)
    assert.equal(opened.draft.sections[0].blocks[0].text, (await again.request(`/runs/${version.runId}/artifact/sections/${original.sections[0].id}`)).blocks[0].text)
    if (version.kind === 'snapshot') {
      assert.equal(version.projectId, 1)
      assert.equal(opened.draft.sections[0].blocks[0].text, body)
    }
  }
  assert.equal(existsSync(project), false)
  assert.deepEqual(runs(), before)
  const reads: string[] = []
  db.setAuthorizer((action, table, column) => {
    if (action === constants.SQLITE_READ && (column === 'manifest' || column === 'output')) reads.push(`${table}.${column}`)
    return constants.SQLITE_OK
  })
  assert.equal(listVersions(db).length, 4)
  assert.equal(reads.length, 0)
  readVersion(db, same[0])
  assert.ok(reads.includes('artifacts.manifest'))
  db.setAuthorizer(null)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('新封存和普通报告立即可读，显式另存不改变工作内底稿和交付', { timeout: 35000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { id: agentId } = await app.request('/agents', { name: '方乔', role: '编辑', provider: 'lab', model: 'scout' })
  for (const goal of ['分开交回稿件与说明', '比较协作框架']) {
    const task = await app.request('/tasks', { goal })
    const { id } = await app.request(`/tasks/${task.id}/runs`, { agentId, requestId: crypto.randomUUID() })
    await waitRun(app, id, r => r.status === 'succeeded')
  }
  const versions: ArtifactVersion[] = await app.request('/artifacts')
  assert.deepEqual(versions.map(v => v.kind).sort(), ['legacy', 'snapshot'])
  const first = versions.find(v => v.kind === 'snapshot')!
  const { draft } = await app.request(path(first))
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const basis = [{ runId: first.runId, digest: first.digest }]
  checkBasis(db, 1, { ...draft, basis })
  assert.throws(() => checkBasis(db, 2, { ...draft, basis }), /本工作/)
  const before = await app.request('/tasks')
  const input = { requestId: 'revision', title: '改稿', text: '花开了。' }
  await assert.rejects(app.request('/artifacts', { ...input, runId: first.runId }), /版本/)
  const saved = await app.request('/artifacts', { ...input, parent: { artifactId: first.artifactId, versionId: first.versionId } })
  assert.equal(saved.parentVersionId, first.versionId)
  assert.equal(saved.taskId, null)
  assert.equal(saved.author, '我')
  assert.deepEqual(await app.request('/tasks'), before)
})

test('损坏清单、丢失原件或附件各报其缺，不用说明或新候选替换', { timeout: 30000 }, async t => {
  const { dir } = await oldLibrary(t)
  const db = new DatabaseSync(join(dir, 'board.sqlite'))
  t.after(() => db.close())
  const data = ['原始台账', '附件说明']
  const assets = data.map((caption, i) => ({ id: 'file' + i, caption, mediaType: 'text/plain',
    relation: i === 0 ? 'work' : 'attachment', digest: sha(caption), byteLength: Buffer.byteLength(caption) }))
  const manifest = JSON.stringify({ formatVersion: 1, title: '报价报告', assets,
    sections: [{ id: 's', title: '报价', blocks: [{ id: 't', kind: 'text', text: '只能看到这一段' }] }] })
  db.prepare("UPDATE artifacts SET manifest=?,digest=? WHERE runId='report'").run(manifest, sha(manifest))
  for (const a of assets) db.prepare("INSERT INTO artifact_assets VALUES('report',?,?)").run(a.id, a.digest)
  db.exec("UPDATE artifacts SET manifest='{}' WHERE runId='team'")
  const app = await launch(dir)
  t.after(app.close)
  const list: ArtifactVersion[] = await app.request('/artifacts')
  const byRun = (id: string) => list.find(v => v.runId === id)!
  await assert.rejects(app.request(path(byRun('team'))), /清单/)
  const { artifactId, versionId } = byRun('report')
  const parent = { artifactId, versionId }
  const input = { requestId: 'copy', parent, text: '新稿', title: '报价报告' }
  const partial = await app.request(path(parent))
  assert.equal(partial.draft.sections[0].blocks[0].text, '只能看到这一段')
  assert.match(partial.gaps[0], /原件.*原始台账/)
  assert.match(partial.gaps[1], /附件.*附件说明/)
  await assert.rejects(app.request('/artifacts', input), /原件/)
  const folder = join(dir, 'artifacts', '1')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, assets[0].digest), data[0])
  await assert.rejects(app.request('/artifacts', input), /附件/)
  writeFileSync(join(folder, assets[1].digest), data[1])
  assert.deepEqual((await app.request(path(parent))).gaps, [])
  const child = await app.request('/artifacts', input)
  db.exec("DELETE FROM artifact_assets; DELETE FROM artifact_deliveries WHERE runId='report'; DELETE FROM artifacts WHERE runId='report'")
  await assert.rejects(app.request(path(parent)), /清单/)
  await assert.rejects(app.request('/runs/report/artifact'), /清单/)
  assert.deepEqual(await app.request('/artifacts', input), child)
  assert.equal((await app.request(path(child))).draft.sections[0].blocks[0].text, '新稿')
  db.exec("UPDATE runs SET output='同名新稿' WHERE id='foreign'")
  await assert.rejects(app.request(path(byRun('foreign'))), /原件/)
  await assert.rejects(app.request('/runs/foreign/artifact'), /原件/)
  db.exec("UPDATE runs SET output='' WHERE id='foreign'")
  await assert.rejects(app.request(path(byRun('foreign'))), /原件/)
})
