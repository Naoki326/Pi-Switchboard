import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { artifactFor } from '../src/artifacts/routes.ts'
import { baseline, sha } from './artifact-baseline.ts'
import { hallCommit, hallFiles } from './artifact-hall.ts'
import { codeId, patch, seed } from './artifact-fixture.ts'
import { launch } from './fixture.ts'

function seal(db: DatabaseSync, id: string, draft: object) {
  const manifest = JSON.stringify(draft)
  const digest = sha(manifest)
  db.prepare(`INSERT INTO artifacts SELECT r.id,r.taskId,r.cycle,r.executor,p.id,r.revision,?,?
    FROM runs r LEFT JOIN run_sources p ON p.runId=r.id WHERE r.id=?`).run(manifest, digest, id)
  return digest
}

test('重启只读旧快照和旧报告，不给历史交付补写封存标记', async t => {
  const first = await launch()
  try { await seed(first) } finally { await first.close() }
  const db = new DatabaseSync(join(first.dir, 'board.sqlite'))
  t.after(() => db.close())
  const digest = seal(db, codeId, { formatVersion: 1, title: '旧稿', assets: [], sections: [
    { id: 'part', title: '开头', blocks: [{ id: 'p', kind: 'text', text: '原文' }] },
  ] })
  const app = await launch(first.dir)
  t.after(app.close)
  assert.equal((await app.request(`/runs/${codeId}/report`)).hasArtifact, true)
  assert.equal((await app.request(`/runs/${codeId}/artifact`)).digest, digest)
  assert.equal((await app.request('/runs/report/report')).hasArtifact, false)
  assert.equal((await app.request('/runs/report/artifact')).kind, 'legacy')
  assert.equal(db.prepare('SELECT count(*) n FROM artifact_deliveries').get()!.n, 0)
})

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
  await app.request('/projects', { name: '原项目', path: app.project })
  db.prepare('INSERT INTO run_resources VALUES(?,1,1,1,NULL)').run(codeId)
  const digest = seal(db, codeId, { formatVersion: 1, title: '作品', sections: [section], assets: [asset], summary })
  db.prepare('INSERT INTO artifact_assets VALUES(?,?,?)').run(codeId, asset.id, asset.digest)
  await app.request('/projects/1/resources', { id: 1, revision: 1, path: app.second })
  await app.request('/projects', { name: '重用旧路径', path: app.project })
  db.exec('UPDATE tasks SET projectId=2 WHERE id=1')
  assert.equal(artifactFor(db, codeId)?.projectId, 1)
  const path = `/runs/${codeId}/artifact`
  const get = (suffix: string) => fetch(app.url + '/api' + path + suffix)
  assert.deepEqual(await app.request(path), { runId: codeId, taskId: 1, kind: 'snapshot', digest, title: '作品',
    sections: [{ id: 'part', title: '章节' }], assets: [asset] })
  assert.deepEqual(await app.request(path + '/hints'), { runId: codeId, digest,
    summary: summary.map(item => ({ ...item, runId: codeId, digest })) })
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
  db.exec("UPDATE artifact_assets SET digest='wrong'")
  assert.equal((await get('/assets/file')).status, 409)
  db.prepare('UPDATE artifact_assets SET digest=?').run(asset.digest)
  const forged = JSON.stringify({ formatVersion: 1, title: '作品', sections: [section], assets: [{ ...asset, mediaType: 'image/png' }] })
  db.prepare('UPDATE artifacts SET manifest=?,digest=?').run(forged, sha(forged))
  assert.equal((await get('/assets/file')).status, 409)
  for (const mismatch of ['taskId=2', 'cycle=cycle+1', "author='另一位'", 'revision=NULL']) {
    db.exec(`BEGIN; UPDATE artifacts SET ${mismatch}`)
    assert.throws(() => artifactFor(db, codeId))
    db.exec('ROLLBACK')
  }
  db.exec("UPDATE artifacts SET manifest='{}'")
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
    if (change !== 'agentId=NULL') db.exec("DELETE FROM delivery_submissions WHERE runId='report'")
    assert.equal(artifactFor(db, 'report'), undefined)
    db.exec('ROLLBACK')
  }
  db.exec("INSERT INTO delivery_documentation VALUES('report','[]',1)")
  assert.equal((await fetch(url)).status, 404)
  assert.equal((await app.request('/runs/report/report')).hasArtifact, false)
})

test('无项目和两版旧稿重启后可逐段读取，原文、行号和摘要值不串版', async t => {
  const original = await baseline()
  await original.close()
  const app = await launch(original.dir)
  t.after(app.close)
  t.diagnostic(original.real ? '核对四份原件' : '只测脱敏替身')
  for (const { id, output, taskId } of original.rows) {
    const path = `/runs/${id}/artifact`
    const index = await app.request(path)
    assert.equal(index.kind, 'legacy')
    assert.equal(index.digest, sha(output))
    assert.equal(index.taskId, taskId)
    const lines = output.split(/\r\n?|\n/)
    let raw = ''
    for (const entry of index.sections) {
      const section = await app.request(path + '/sections/' + entry.id)
      assert.equal(section.id, entry.id)
      assert.equal(section.source.id, id)
      assert.equal(section.source.digest, sha(output))
      assert.ok(section.source.startLine >= 1 && section.source.endLine <= lines.length)
      const block = section.blocks[0]
      if (block.kind === 'code') raw = block.text
      else if (block.kind === 'markdown' || index.sections.length === 1) raw += block.text
    }
    assert.equal(sha(raw), sha(output))
    assert.equal(sha((await app.request(`/runs/${id}/report`)).output), sha(output))
  }
  const [, a, b] = original.rows
  const other = (await app.request(`/runs/${a.id}/artifact`)).sections[0].id
  assert.equal((await fetch(`${app.url}/api/runs/${b.id}/artifact/sections/${other}`)).status, 404)
})

test('大目录按 UTF-8 字节分页，取消后能重试，不下发正文或二进制', async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const sections = Array.from({ length: 1000 }, (_, i) => ({ id: 's' + i, title: '中'.repeat(60),
    blocks: [{ id: 'b', kind: 'text', text: 'x'.repeat(1024) }] }))
  const assets = Array.from({ length: 500 }, (_, i) => ({ id: 'a' + i, mediaType: 'text/plain', byteLength: 0,
    digest: sha(''), caption: '附件'.repeat(20), relation: 'attachment' }))
  seal(db, 'report', { formatVersion: 1, title: '作品', sections, assets })
  const url = app.url + '/api/runs/report/artifact'
  const controller = new AbortController()
  const request = fetch(url, { signal: controller.signal })
  controller.abort()
  await assert.rejects(request, { name: 'AbortError' })
  const ids: string[] = []
  for (;;) {
    const res = await fetch(url + '?offset=' + ids.length)
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.ok(Buffer.byteLength(text) <= 128 * 1024)
    const page = JSON.parse(text)
    assert.ok(page.sections.length + page.assets.length > 0)
    for (const item of [...page.sections, ...page.assets]) {
      assert.ok(!('blocks' in item))
      ids.push(item.id)
    }
    if (!page.nextOffset) break
    assert.equal(page.nextOffset, ids.length)
  }
  assert.deepEqual(ids, [...sections, ...assets].map(s => s.id))
  for (const offset of ['-1','1.2','1500']) assert.equal((await fetch(url + '?offset=' + offset)).status, 400)
})

test('合法长标题和附件说明不截断原件，目录超长项按本版单独读取', async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const title = '书名'.repeat(24000)
  const section = { id: 'part', title: '章'.repeat(46000), blocks: [{ id: 'p', kind: 'text', text: '原文' }] }
  const asset = { id: 'x', mediaType: 'text/plain', byteLength: 0, digest: sha(''), caption: '注'.repeat(47000), relation: 'work' }
  const digest = seal(db, 'report', { formatVersion: 1, title, sections: [section], assets: [asset] })
  const url = app.url + '/api/runs/report/artifact'
  for (const offset of [0,1]) {
    const page = await fetch(url + '?offset=' + offset)
    assert.equal(page.status, 200)
    const text = await page.text()
    assert.ok(Buffer.byteLength(text) <= 128 * 1024)
    const item = JSON.parse(text)
    assert.equal(item.entryOffset, offset)
    assert.equal(item.nextOffset, offset ? undefined : 1)
    const entry = await fetch(url + '/entries/' + offset + '?digest=' + digest)
    const detail = await entry.json()
    assert.equal(detail.title, title)
    assert.deepEqual(offset ? detail.assets[0] : detail.sections[0], offset ? asset : { id: 'part', title: section.title })
    assert.equal((await fetch(url + '/entries/' + offset + '?digest=other')).status, 412)
  }
})

test('分段导出可中途取消和重试，最后一件缺失时先返回错误', async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const folder = join(app.dir, 'artifacts', '1')
  mkdirSync(folder, { recursive: true })
  const data = Buffer.alloc(4 * 1024 * 1024, 42)
  const tail = Buffer.from('末件')
  const assets = [data, tail].map((bytes, i) => ({ id: 'a' + i, caption: '附件', relation: 'attachment',
    mediaType: 'application/octet-stream', byteLength: bytes.length, digest: sha(bytes) }))
  const blocks = assets.map(a => ({ id: a.id, kind: 'file', assetId: a.id, name: a.caption }))
  seal(db, 'report', { formatVersion: 1, title: '导出', sections: [{ id: 's', title: '文档', blocks }], assets })
  for (const a of assets) db.prepare('INSERT INTO artifact_assets VALUES(?,?,?)').run('report', a.id, a.digest)
  const url = app.url + '/api/runs/report/artifact/export'
  writeFileSync(join(folder, assets[0].digest), data)
  assert.equal((await fetch(url)).status, 409)
  writeFileSync(join(folder, assets[1].digest), tail)
  const first = await fetch(url)
  assert.equal(first.headers.get('transfer-encoding'), 'chunked')
  const reader = first.body!.getReader()
  assert.equal((await reader.read()).done, false)
  await reader.cancel()
  const retry = await fetch(url)
  assert.equal(retry.status, 200)
  const html = await retry.text()
  for (const bytes of [data, tail]) assert.ok(html.includes(bytes.toString('base64')))
  assert.ok(html.endsWith('</html>'))
})

test('大厅固定材料重启后逐件下载，比对原件且旧图仍按交付清单读取', async t => {
  if (spawnSync('git', ['cat-file', '-e', hallCommit], { timeout: 5000 }).status !== 0) return t.skip('缺历史树')
  const files = hallFiles()
  const first = await launch()
  try { await seed(first) } finally { await first.close() }
  const db = new DatabaseSync(join(first.dir, 'board.sqlite'))
  t.after(() => db.close())
  const folder = join(first.dir, 'artifacts', '1')
  mkdirSync(folder, { recursive: true })
  const assets = Array.from(files, ([caption, data], i) => {
    writeFileSync(join(folder, sha(data)), data)
    return { id: 'a' + i, caption, mediaType: caption.endsWith('.png') ? 'image/png' : 'text/plain',
      byteLength: data.length, digest: sha(data), relation: 'work' }
  })
  const blocks = assets.map(a => ({ id: a.id, kind: 'file', assetId: a.id, name: a.caption }))
  const cwd = join(first.dir, 'development', codeId)
  mkdirSync(cwd, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['--git-dir=.', '--work-tree=.', ...args], { cwd, timeout: 5000, encoding: 'utf8' }).trim()
  git('init', '-q')
  const image = assets.find(a => a.mediaType === 'image/png')!
  writeFileSync(join(cwd, 'preview.png'), files.get(image.caption)!)
  git('add', 'preview.png')
  const tree = git('write-tree')
  db.prepare('UPDATE runs SET revision=? WHERE id=?').run(tree, codeId)
  db.prepare('UPDATE revisions SET data=? WHERE runId=?').run(JSON.stringify({ root: codeId, tree, files: ['preview.png'] }), codeId)
  const section = { id: 'hall', title: '材料', blocks }
  seal(db, codeId, { formatVersion: 1, title: '大厅', sections: [section], assets })
  for (const a of assets) db.prepare('INSERT INTO artifact_assets VALUES(?,?,?)').run(codeId, a.id, a.digest)
  const app = await launch(first.dir)
  t.after(app.close)
  const path = `/runs/${codeId}/artifact`
  assert.deepEqual((await app.request(path)).assets, assets)
  assert.deepEqual(await app.request(path + '/sections/hall'), section)
  for (const a of assets) {
    const res = await fetch(app.url + '/api' + path + '/assets/' + a.id)
    assert.equal(res.status, 200)
    assert.equal(sha(Buffer.from(await res.arrayBuffer())), a.digest)
  }
  const old = await fetch(`${app.url}/api/runs/${codeId}/image?path=preview.png`)
  assert.equal(sha(Buffer.from(await old.arrayBuffer())), image.digest)
})
