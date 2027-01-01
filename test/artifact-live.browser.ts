import assert from 'node:assert/strict'
import { renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { recordViews } from '../src/artifacts/catalog.ts'
import { moduleDigest } from '../src/artifacts/view-package.ts'
import { catalogFixture, packages, sample } from './artifact-catalog-fixture.ts'
import { launch } from './fixture.ts'
import { bindRun } from './project-resource-fixture.ts'

const play = ['抬头', '回望']
const output = JSON.stringify({ n: 1, play })
function plugin() {
  const module = Buffer.from(`let ctx
    export function mount(c) {
      if(!c.legacy) throw Error()
      ctx = c
      return {tree:{kind:'button',key:'shot',label:c.projection.play[1]}}
    }
    export function update(e) {
      return {...mount(ctx), selection:e.type==='select'?ctx.anchors[1]:undefined}
    }
    export function dispose(){}`)
  const digest = moduleDigest(module)
  const { pin, manifest } = sample('cut')
  return { module, pin: { ...pin, digest }, manifest: { ...manifest, digest, name: '分镜核对', legacyJson: { array: 'play', required: { n: 'number' } } } }
}

test('旧交付打开时发现项目包，按原字段选段，撤包不动历史', { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { db } = await catalogFixture(app)
  t.after(() => db.close())
  db.prepare("UPDATE runs SET output=?, cwd=? WHERE id='report'").run(output, app.project)
  db.prepare("UPDATE runs SET output=?, cwd=? WHERE id='team'").run('核对说明', app.project)
  bindRun(db, 'report', 1)
  bindRun(db, 'team', 1)
  const api = '/runs/report/artifact'
  const before = await app.request(api)
  assert.equal(before.catalog, undefined)
  packages(app.project, [plugin()])
  const after = await app.request(api)
  assert.equal(after.catalog?.views[0]?.name, '分镜核对')
  assert.equal(after.digest, before.digest)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true })
  page.setDefaultTimeout(5000)
  await page.goto(app.url + '/#desk/1/team')
  await page.locator('.art-site').getByText('打开阅览器').tap()
  await page.getByText(/分镜核对.*不适用/).waitFor()
  await page.getByRole('button', { name: /切换到可用交付/ }).tap()
  await page.locator('.reader-views').getByText('分镜核对').tap()
  await page.getByRole('button', { name: '回望', exact: true }).tap()
  const [arr] = after.sections.filter((s: {title:string}) => s.title === 'play')
  const target = after.sections.find((s: {parentId:string;title:string}) => s.parentId === arr.id && s.title === '[1]')
  await page.locator(`.art-actions[data-section="${target.id}"]`).waitFor()
  renameSync(join(app.project, 'artifact-views'), join(app.dir, 'removed'))
  await page.getByText(/项目视图已撤下/).waitFor()
  assert.equal((await app.request(api)).catalog, undefined)
  assert.equal(db.prepare("SELECT output FROM runs WHERE id='report'").get()?.output, output)
  assert.equal(db.prepare('SELECT count(*) n FROM artifacts').get()?.n, 0)
})

test('发现不会发布正式版本，目录撤除后已预览的版本也不能复活', async t => {
  const app = await launch()
  t.after(app.close)
  const { db, start } = await catalogFixture(app)
  t.after(() => db.close())
  const first = sample('cut')
  const preview = start([sample('cut', '2.0.0')], true)
  await recordViews(db, app.dir, preview.id, { startingTree: preview.base })
  const api = '/runs/' + preview.id + '/artifact/views'
  packages(app.project, [first])
  assert.equal((await app.request(api)).views[0].source, 'preview')
  assert.equal(db.prepare('SELECT count(*) n FROM view_versions').get()?.n, 0)
  const fixed = start([sample('cut', '1.0.0', 'final')])
  await recordViews(db, app.dir, fixed.id, 'project')
  const next = start([sample('cut', '2.0.1')], true)
  await recordViews(db, app.dir, next.id, { startingTree: next.base })
  packages(app.project, [])
  for (const id of [next.id, fixed.id])
    assert.equal((await fetch(app.url + '/api/runs/' + id + '/artifact/views/cut')).status, 404)
  renameSync(join(app.project, 'artifact-views'), join(app.dir, 'withdrawn'))
  assert.deepEqual((await app.request('/runs/' + fixed.id + '/artifact/views')).views, [])
})

test('本机发现拒绝链接、内容替换、跨项目、错误或有歧义的原稿', async t => {
  const app = await launch()
  t.after(app.close)
  const { db, start } = await catalogFixture(app)
  t.after(() => db.close())
  db.prepare("UPDATE runs SET output=?, cwd=? WHERE id='report'").run(output, app.project)
  bindRun(db, 'report', 1)
  const p = plugin()
  packages(app.project, [p])
  const path = '/runs/report/artifact/views'
  const status = async () => (await fetch(app.url + '/api' + path + '/cut')).status
  const entry = join(app.project, 'artifact-views/cut/main.js')
  const external = join(app.dir, 'elsewhere.js')
  writeFileSync(external, p.module)
  unlinkSync(entry)
  symlinkSync(external, entry)
  assert.equal(await status(), 404)
  unlinkSync(entry)
  packages(app.project, [p])
  assert.equal(await status(), 200)
  const sealed = start()
  assert.equal((await app.request('/runs/' + sealed.id + '/artifact')).catalog.views[0].id, 'cut')
  writeFileSync(entry, 'bad')
  assert.notEqual(await status(), 200)
  const changed = plugin()
  changed.module = Buffer.concat([p.module, Buffer.from(' // changed')])
  changed.manifest.digest = changed.pin.digest = moduleDigest(changed.module)
  packages(app.project, [changed])
  assert.notEqual(await status(), 200)
  packages(app.project, [p])
  for (const raw of ['{"n":1,"play":["a"],"play":["b"]}', '{"n":"1","play":["a"]}', '{"n":1,"play":[]}', '{"n":1,"play":[1]}']) {
    db.prepare("UPDATE runs SET output=? WHERE id='report'").run(raw)
    assert.equal(await status(), 404)
  }
  db.prepare("UPDATE runs SET output=? WHERE id='report'").run(output)
  assert.equal(await status(), 200)
  db.exec('UPDATE tasks SET projectId=NULL WHERE id=1')
  assert.equal(await status(), 404)
})
