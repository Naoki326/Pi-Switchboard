import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { recordViews, visibleViews } from '../src/artifacts/catalog.ts'
import { matchViews, moduleDigest, parseViewIndex, validateViewPackage } from '../src/artifacts/view-package.ts'
import { launch, prepare, waitRun } from './fixture.ts'
import { catalogFixture, packages, sample } from './artifact-catalog-fixture.ts'

const first = sample('first'), second = sample('second')
const json = (data: unknown) => Buffer.from(JSON.stringify(data))

test('只接受固定单文件，按投影、默认项和能力匹配，不猜歧义', async () => {
  for (const id of ['../x', '/x', 'a:b', 'x\\y']) assert.throws(() => parseViewIndex(json({ views: [{ ...first.pin, id }] })))
  assert.throws(() => parseViewIndex(json({ views: [first.pin, first.pin] })))
  for (const entry of ['../main.js', '/main.js', 'main.html']) {
    await assert.rejects(validateViewPackage(first.pin, json({ ...first.manifest, entry }), first.module))
  }
  for (const module of [Buffer.from('/* export function mount(){} */'), Buffer.concat([Buffer.from('import "dep";'), first.module])]) {
    const digest = moduleDigest(module)
    await assert.rejects(validateViewPackage({ ...first.pin, digest }, json({ ...first.manifest, digest }), module))
  }
  const projection = { schema: 'sample', schemaVersion: 2, anchors: [], dataRef: { assetId: 'a' } }
  const views = [first.manifest, second.manifest]
  assert.equal(matchViews(views, [projection]).matches[0].selected, null)
  assert.equal(matchViews([views[0], { ...views[1], default: true }], [projection]).matches[0].selected, 'second')
  assert.deepEqual(matchViews([{ ...views[0], apiMajor: 2 }, { ...views[1], requiredFeatures: ['future'] }], [projection]).views, [])
  assert.deepEqual(matchViews(views, [{ ...projection, schemaVersion: 3 }]).views, [])
})

test('按交付预览、并发换代、回退、重启、迁移和撤除均不改写作品', { timeout: 45000 }, async t => {
  let app = await launch()
  t.after(() => app.close())
  const { db, start, digest } = await catalogFixture(app)
  t.after(() => db.close())
  const publish = (id: string) => recordViews(db, app.dir, id, 'project')
  const old = start([first, second])
  await publish(old.id)
  const path = (id = old.id) => `/runs/${id}/artifact/views`
  const read = (id = old.id) => app.request(path(id))
  const index = await read()
  assert.equal(index.matches[0].selected, 'first')
  assert.equal(index.views.length, 2)
  assert.ok(!JSON.stringify(index).includes('never execute'))
  writeFileSync(join(old.cwd, 'artifact-views/first/main.js'), 'wrong')
  assert.equal((await app.request(path() + '/first')).module, first.module.toString())
  const preview = start([sample('first', '2.0.0')], true)
  await recordViews(db, app.dir, preview.id, { startingTree: preview.base })
  assert.equal((await read(preview.id)).views[0].source, 'preview')
  assert.equal((await read()).views[0].version, '1.0.0')
  const incomplete = sample('broken')
  incomplete.manifest.entry = 'absent.js'
  await assert.rejects(publish(start([second, incomplete]).id), /缺少视图模块/)
  assert.deepEqual((await read()).matches[0].ids, ['second'])
  const bad = start([sample('first', '1.0.0', 'bad')])
  await assert.rejects(publish(bad.id), /同版本/)
  assert.deepEqual((await read()).views, [])
  const older = start([first, second]), newer = start([sample('first', '2.0.0')])
  await Promise.all([publish(older.id), publish(newer.id)])
  await app.close()
  app = await launch(app.dir)
  assert.equal((await read()).views[0].version, '2.0.0')
  assert.equal((await fetch(app.url + '/api' + path() + '/first?viewDigest=' + first.pin.digest)).status, 412)
  await publish(start([first]).id)
  assert.equal((await read()).views[0].version, '1.0.0')
  db.prepare("INSERT INTO projects VALUES(2,'新项目',?)").run(app.second)
  db.exec('UPDATE tasks SET projectId=2 WHERE id=1')
  assert.deepEqual((await read()).views, [])
  db.exec('UPDATE tasks SET projectId=NULL WHERE id=1')
  assert.deepEqual((await read()).views, [])
  db.exec('UPDATE tasks SET projectId=1 WHERE id=1')
  await publish(start().id)
  await publish(old.id)
  assert.deepEqual((await visibleViews(db, app.dir, old.id)).map(v => v.id), ['first', 'second'])
  assert.deepEqual((await read(preview.id)).views, [])
  assert.equal((await fetch(app.url + '/api' + path() + '/first')).status, 404)
  assert.equal((await app.request(`/runs/${old.id}/artifact`)).digest, digest)
})

test('固定索引撤下 first 时，second 摘要错误不能让旧模块或预览复活', { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { db, start } = await catalogFixture(app)
  t.after(() => db.close())
  const publish = (id: string) => recordViews(db, app.dir, id, 'project')
  const old = start([first, second])
  await publish(old.id)
  const preview = start([sample('first', '2.0.0')], true)
  await recordViews(db, app.dir, preview.id, { startingTree: preview.base })
  const path = (id: string) => `/runs/${id}/artifact/views`
  assert.equal((await app.request(path(old.id) + '/first')).module, first.module.toString())
  assert.equal((await app.request(path(preview.id) + '/first')).version, '2.0.0')

  const broken = start([{ ...second, module: first.module }])
  await assert.rejects(publish(broken.id), /digest/)
  for (const id of [old.id, preview.id]) {
    assert.equal((await fetch(app.url + '/api' + path(id) + '/first')).status, 404)
    assert.deepEqual((await app.request(path(id))).matches[0].ids, ['second'])
    assert.equal((await app.request(path(id) + '/second')).module, second.module.toString())
  }
  await assert.rejects(publish(broken.id), /digest/)
  await publish(old.id)
  await recordViews(db, app.dir, preview.id, { startingTree: preview.base })
  assert.deepEqual((await app.request(path(preview.id))).matches[0].ids, ['second'])
  assert.deepEqual((await visibleViews(db, app.dir, old.id)).map(v => v.id), ['first', 'second'])
})

test('无效索引不撤除，索引有效但包暂缺时只撤除，同代重试才整体换版', { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { db, start } = await catalogFixture(app)
  t.after(() => db.close())
  const publish = (id: string) => recordViews(db, app.dir, id, 'project')
  const old = start([first, second])
  const read = async () => (await app.request(`/runs/${old.id}/artifact/views`)).views
    .map((v: { id: string; version: string }) => `${v.id}@${v.version}`)
  await publish(old.id)
  await assert.rejects(publish(start([second, second]).id), /index.id/)
  assert.deepEqual(await read(), ['first@1.0.0', 'second@1.0.0'])

  const next = start([sample('third'), sample('second', '2.0.0')])
  const oid = execFileSync('git', ['--git-dir=.', 'rev-parse', `${next.tree}:artifact-views/second/main.js`],
    { cwd: next.cwd, encoding: 'utf8', timeout: 5000 }).trim()
  const object = join(next.cwd, 'objects', oid.slice(0, 2), oid.slice(2))
  renameSync(object, object + '.off')
  await assert.rejects(publish(next.id))
  assert.deepEqual(await read(), ['second@1.0.0'])
  renameSync(object + '.off', object)
  await publish(next.id)
  assert.deepEqual(await read(), ['third@1.0.0', 'second@2.0.0'])
})

test('固定树暂时不可读时保留旧目录，同代可重试但不能越过撤除', { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { db, start } = await catalogFixture(app)
  t.after(() => db.close())
  const publish = (id: string) => recordViews(db, app.dir, id, 'project')
  const old = start([first])
  const read = async () => (await app.request(`/runs/${old.id}/artifact/views`)).views.map((v: { id: string }) => v.id)
  await publish(old.id)
  const next = start([second, first])
  const ref = join(next.cwd, 'refs/snapshots/base')
  renameSync(ref, ref + '.off')
  await assert.rejects(publish(next.id))
  assert.deepEqual(await read(), ['first'])
  renameSync(ref + '.off', ref)
  await publish(next.id)
  assert.deepEqual(await read(), ['second', 'first'])

  const same = start([second, first])
  writeFileSync(join(same.cwd, 'refs/snapshots/base'), old.tree + '\n')
  await assert.rejects(publish(same.id), /固定版本/)
  await publish(start([]).id)
  writeFileSync(join(same.cwd, 'refs/snapshots/base'), same.tree + '\n')
  await publish(same.id)
  assert.deepEqual(await read(), [])
})

test('批量读取跨批次仍按索引排序，已校验清单不能掩盖模块被替换', { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { db, start } = await catalogFixture(app)
  t.after(() => db.close())
  const samples = Array.from({ length: 10 }, (_, i) => sample(`pkg${9 - i}`, '1.0.0', 'x'.repeat(480 * 1024)))
  const old = start(samples)
  await recordViews(db, app.dir, old.id, 'project')
  const read = () => app.request(`/runs/${old.id}/artifact/views`)
  assert.deepEqual((await read()).matches[0].ids, samples.map(s => s.pin.id))
  samples[0].module = samples[1].module
  await assert.rejects(recordViews(db, app.dir, start(samples).id, 'project'), /digest/)
  assert.deepEqual((await read()).matches[0].ids, samples.map(s => s.pin.id))
})

test('真实当前项目起点刷新，指定旧交付接续不发布', { timeout: 60000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId, agentId } = await prepare(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  async function run(startFrom?: object) {
    const { id: taskId } = await app.request('/tasks', { projectId, goal: '历史交付回环', startFrom })
    const { id } = await app.request(`/tasks/${taskId}/runs`, { agentId, requestId: crypto.randomUUID() })
    const result = await waitRun(app, id, r => r.status === 'succeeded', 30000)
    return { taskId, runId: id, tree: result.revision }
  }
  packages(app.project, [first, second])
  const old = await run()
  const count = () => db.prepare('SELECT json_array_length(views) n FROM view_catalog WHERE project=?').get(projectId)?.n
  assert.equal(count(), 2)
  packages(app.project, [])
  await run()
  assert.equal(count(), 0)
  await run(old)
  assert.equal(count(), 0)
})
