import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { baseline, sha } from './artifact-baseline.ts'
import { hallFiles } from './artifact-hall.ts'

test('正文先于原报告，跨页搜索、资源重试与换版不串读', async t => {
  const app = await baseline()
  t.after(app.close)
  const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const files = hallFiles()
  const source = files.get('web/hall-motion.ts')!.toString()
  const images = [...files].filter(([name]) => name.endsWith('.png'))
  const folder = join(app.dir, 'artifacts', '1')
  mkdirSync(folder, { recursive: true })
  const assets = images.map(([caption, data], i) => {
    writeFileSync(join(folder, sha(data)), data)
    return { id: `img${i}`, caption, digest: sha(data), byteLength: data.length, relation: 'work', mediaType: 'image/png' }
  })
  const sections = assets.map((asset, i) => ({ id: `part${i}`, title: `画面 ${i}`, blocks: [
    { id: 'description', kind: 'text', text: i ? '画面说明' : '封存正文首段' },
    { id: 'picture', kind: 'media', assetId: asset.id, name: `截图${i}.png` },
  ] }))
  const manifest = JSON.stringify({ formatVersion: 1, title: '大厅画面', assets, sections: [...sections,
    { id: 'code', title: '动画源码', blocks: [{ id: 'ts', kind: 'code', text: source }] },
  ] })
  db.prepare(`INSERT INTO artifacts SELECT id,taskId,cycle,executor,NULL,revision,?,? FROM runs WHERE id='report'`).run(manifest, sha(manifest))
  for (const asset of assets) db.prepare("INSERT INTO artifact_assets VALUES('report',?,?)").run(asset.id, asset.digest)
  db.prepare("UPDATE runs SET output=? WHERE id='team'").run(JSON.stringify({ groups: [{ name: '旧版字段', note: 'x'.repeat(4096) }] }))
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: width === 1440 ? 960 : 844 }, hasTouch: width < 500 })
    page.setDefaultTimeout(4500)
    const errors: string[] = []
    page.on('pageerror', e => errors.push(e.message))
    await page.route('**/artifact?taskId=1', route => route.fulfill({ status: 409 }), { times: 1 })
    await page.route('**/sections/part1?*', route => route.fulfill({ status: 503 }), { times: 1 })
    await page.route('**/assets/img0?*', route => route.fulfill({ status: 409 }), { times: 1 })
    await page.goto(app.url + '/#desk/1/report')
    const open = page.getByRole('button', { name: '阅读全文' })
    await open.click()
    const reader = page.getByRole('dialog', { name: '成果阅览器' })
    const body = reader.locator('.art-body')
    await reader.getByText('重试读取作品').click()
    await body.getByText('封存正文首段').waitFor()
    assert.ok(await reader.locator('.art-page').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    assert.ok(await reader.evaluate(el => el.querySelector('.art-body')!.getBoundingClientRect().top < el.querySelector('.art-summary')!.getBoundingClientRect().top))
    assert.match(await body.getByText('导出作品').getAttribute('href') ?? '', /runs\/report\/artifact\/export\?taskId=1&digest=/)
    const exported = page.waitForEvent('download')
    await body.getByText('导出作品').click()
    assert.ok(readFileSync(await (await exported).path(), 'utf8').includes('封存正文首段'))
    await body.getByText('重试区块').click()
    await body.getByText('重试图片').click()
    await body.getByRole('button', { name: '放大图片：截图0.png' }).click()
    const zoom = page.getByRole('dialog', { name: /查看图片/ })
    await zoom.locator('img').evaluate((image: HTMLImageElement) => image.decode())
    await page.keyboard.press('Escape')
    await zoom.waitFor({ state: 'hidden' })
    const download = page.waitForEvent('download')
    await body.getByText('下载 截图1.png', { exact: true }).click()
    assert.equal(sha(readFileSync(await (await download).path())), assets[1].digest)
    const search = body.getByLabel('搜索正文')
    const line = source.split('\n').find(s => s.includes('export '))!
    await search.fill(line.trim())
    await search.press('Enter')
    await body.locator('code [data-located]').waitFor()
    assert.equal(await body.locator('code').textContent(), source)
    await body.getByText('上一页').click()
    await body.getByText('封存正文首段').waitFor()
    await reader.getByLabel('正在阅读的版本').selectOption('team')
    await body.getByText(/旧版字段/).waitFor()
    await body.getByText(/groups \/ \[0\]/).first().waitFor()
    assert.ok(!(await body.innerText()).includes('封存正文首段'))
    assert.equal(await body.getByText('导出作品').getAttribute('href'), './api/runs/team/artifact/export?taskId=1')
    const legacy = page.waitForEvent('download')
    await body.getByText('导出作品').click()
    assert.ok(readFileSync(await (await legacy).path(), 'utf8').includes('旧版字段'))
    assert.ok(await reader.locator('.art-page').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    await page.keyboard.press('Escape')
    await reader.waitFor({ state: 'detached' })
    assert.ok(await open.evaluate(el => el === document.activeElement))
    assert.deepEqual(errors, [])
    await page.close()
  }
})
