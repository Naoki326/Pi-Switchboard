import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { baseline, sha } from './artifact-baseline.ts'
import { codeId, png, seed } from './artifact-fixture.ts'
import { launch } from './fixture.ts'

test('旧图只取本版清单和历史树，断网核对图片、原报告和全部下载', { timeout: 30000 }, async t => {
  const first = await launch()
  try { await seed(first) } finally { await first.close() }
  const cwd = join(first.dir, 'development', codeId)
  await mkdir(cwd, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['--git-dir=.', '--work-tree=.', ...args],
    { cwd, timeout: 5000, encoding: 'utf8' }).trim()
  git('init', '-q')
  const images = new Map([
    ['图 & 1.png', Buffer.from(png.split(',')[1], 'base64')],
    ['old.GIF', Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')],
  ])
  for (const [name, bytes] of images) await writeFile(join(cwd, name), bytes)
  await writeFile(join(cwd, 'hidden.png'), images.get('图 & 1.png')!)
  git('add', '图 & 1.png', 'old.GIF', 'hidden.png')
  const tree = git('write-tree')
  await writeFile(join(cwd, 'old.GIF'), '非交付版本')
  const original = '![图](图%20%26%201.png)\r\n`old.GIF`\n![缺](hidden.png)\n<script>不可执行</script>\n'
  const db = new DatabaseSync(join(first.dir, 'board.sqlite'))
  t.after(() => db.close())
  db.prepare('UPDATE runs SET revision=?,output=? WHERE id=?').run(tree, original, codeId)
  const revision = (files: string[]) => db.prepare('UPDATE revisions SET data=? WHERE runId=?')
    .run(JSON.stringify({ root: codeId, tree, files }), codeId)
  revision([...images.keys(), 'old.GIF', '../hidden.png', 'ignored.txt'])
  const app = await launch(first.dir)
  const url = `${app.url}/api/runs/${codeId}`
  const path = join(first.dir, 'offline.html')
  try {
    for (const [name, bytes] of images) {
      const res = await fetch(url + '/image?path=' + encodeURIComponent(name))
      assert.equal(res.status, 200)
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes)
    }
    assert.equal((await fetch(url + '/image?path=hidden.png')).status, 404)
    const response = await fetch(url + '/artifact/export')
    assert.equal(response.status, 200)
    const html = await response.text()
    assert.doesNotMatch(html, /<script|<iframe|<object/i)
    assert.equal(html.match(/<img /g)?.length, images.size)
    await writeFile(path, html)
    revision([...images.keys(), 'missing.png'])
    assert.equal((await fetch(url + '/artifact/export')).status, 409)
  } finally { await app.close() }
  if (!process.env.CHROME) return t.diagnostic('未测断网浏览器')
  const browser = await chromium.launch({ executablePath: process.env.CHROME, downloadsPath: first.dir })
  t.after(() => browser.close())
  const page = await browser.newPage({ offline: true, javaScriptEnabled: false, hasTouch: true, viewport: { width: 390, height: 844 } })
  const requests: string[] = []
  page.on('request', req => { if (!/^(file|data):/.test(req.url())) requests.push(req.url()) })
  await page.goto(pathToFileURL(path).href)
  for (const img of await page.locator('main img').all()) {
    const [name, src, width] = await img.evaluate((el: HTMLImageElement) => [el.alt, el.src, el.naturalWidth] as const)
    assert.ok(width > 0)
    assert.deepEqual(Buffer.from(src.split(',')[1], 'base64'), images.get(name))
  }
  const downloads = new Map<string, Buffer>()
  for (const link of await page.locator('a[download]').all()) {
    const [download] = await Promise.all([page.waitForEvent('download'), link.tap()])
    downloads.set(download.suggestedFilename(), await readFile(await download.path()))
  }
  const manifest = JSON.parse(downloads.get('manifest.json')!.toString())
  assert.equal(manifest.digest, sha(original))
  assert.deepEqual(downloads.get(manifest.original), Buffer.from(original))
  assert.equal(manifest.assets.length, images.size)
  for (const asset of manifest.assets) {
    assert.deepEqual(downloads.get(asset.filename), images.get(asset.caption))
    assert.equal(asset.digest, sha(images.get(asset.caption)!))
  }
  const sums = downloads.get('SHA256SUMS')!.toString().trim().split('\n')
  downloads.delete('SHA256SUMS')
  assert.deepEqual(sums.sort(), [...downloads].map(([name, data]) => `${sha(data)}  ${name}`).sort())
  assert.deepEqual(requests, [])
})

test('通过交付接口下载两次修订，只提供相应原件', { timeout: 20000 }, async t => {
  const app = await baseline()
  t.after(app.close)
  const rows = app.rows.filter(row => row.taskId === 8)
  assert.equal(rows.length, 2)
  for (const row of rows) {
    const path = app.url + '/api/runs/' + row.id + '/artifact/export'
    const invalid = await fetch(path + '?taskId=1',{ signal: AbortSignal.timeout(5000) })
    assert.equal(invalid.status,404)
    const res = await fetch(path + '?taskId=8',{ signal: AbortSignal.timeout(5000) })
    assert.equal(res.status,200)
    assert.match(res.headers.get('content-disposition')!, /^attachment; filename="artifact-[\da-f]{12}\.html"$/)
    const html = await res.text()
    assert.ok(html.includes(Buffer.from(row.output).toString('base64')))
    assert.ok(!html.includes(Buffer.from(rows.find(other => other !== row)!.output).toString('base64')))
    assert.doesNotMatch(html,/<script/i)
  }
})
