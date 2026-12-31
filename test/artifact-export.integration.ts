import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { parseArtifact, type ArtifactDraft } from '../src/artifacts/contract.ts'
import { exportArtifact } from '../src/artifacts/export.ts'
import { legacyArtifact } from '../src/artifacts/legacy.ts'
import { samples, sha } from './artifact-baseline.ts'
import { png, report } from './artifact-fixture.ts'
import { hallFiles } from './artifact-hall.ts'

const identity = { runId: 'one', taskId: 1, cycle: 0, author: '作者', projectId: null, revision: null }
const injection = '"></title><script src="https://invalid.example"></script><img src=x onerror=alert(1)>'
const log = '执行记录绝不应出现在作品里'

async function folder() {
  await mkdir('.scratch', { recursive: true })
  return mkdtemp('.scratch/export-')
}

async function sealed(dir: string, files: Map<string, Buffer>, title: string) {
  const objects = join(dir, 'artifacts', '1')
  await mkdir(objects, { recursive: true })
  const draft: ArtifactDraft = { formatVersion: 1, title, sections: [], assets: [] }
  for (const [name, bytes] of files) {
    const id = `item-${draft.assets.length}`
    const image = name.endsWith('.png')
    const digest = sha(bytes)
    await writeFile(join(objects, digest), bytes)
    draft.assets.push({ id, digest, byteLength: bytes.length, caption: name, relation: 'work',
      mediaType: image ? 'image/png' : 'text/plain' })
    draft.sections.push({ id, title: name, blocks: [
      { id: 'file', kind: image ? 'media' : 'file', name, assetId: id },
      ...image ? [] : [{ id: 'code', kind: 'code' as const, text: bytes.toString() }],
    ] })
  }
  const parsed = parseArtifact(draft)
  return { ...identity, kind: 'snapshot' as const, draft: parsed, digest: sha(JSON.stringify(parsed)) }
}

test('legacy 原件保留换行和围栏，不能由区块反推', async () => {
  const original = '  \r\n```json\r\n{"x":1,"x":2}\r\n```\r\n'
  const draft = legacyArtifact('one', original, '旧记录')!
  const html = await text(await exportArtifact('', { ...identity, kind: 'legacy', draft, digest: sha(original) }, original))
  assert.ok(html.includes(Buffer.from(original).toString('base64')))
  assert.ok(html.includes('原报告'))
})

test('快照只导出本版材料，重复引用不复制图片，缺件或同长度损坏不能交出完整包', async t => {
  const dir = await folder()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const image = Buffer.from(png.split(',')[1], 'base64')
  const snap = await sealed(dir, new Map([[injection + '.png', image], ['source', Buffer.from(injection)]]), injection)
  const blocks = snap.draft.sections[0].blocks
  blocks.push({ ...blocks[0], id: 'again' })
  snap.digest = sha(JSON.stringify(snap.draft))
  const html = await text(await exportArtifact(dir, snap, log))
  assert.doesNotMatch(html, /<script|<img src=x|href="https?:/i)
  assert.ok(!html.includes(log) && !html.includes(Buffer.from(log).toString('base64')))
  assert.equal(html.match(/<img /g)?.length, 1)
  assert.ok(html.includes(png))
  await assert.rejects(exportArtifact(dir, { ...snap, taskId: 2 }, log))
  const inFlight = await exportArtifact(dir, snap, log)
  await writeFile(join(dir, 'artifacts', '1', sha(image)), Buffer.alloc(image.length))
  await assert.rejects(text(inFlight))
  await assert.rejects(exportArtifact(dir, snap, log))
})

test('断网打开旧原件和 S，逐块核对正文，逐件下载并校验', { skip: !process.env.CHROME, timeout: 90000 }, async t => {
  const dir = await folder()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const files = hallFiles()
  const snapshot = await sealed(dir, files, '大厅 · 桌面与手机')
  const rows = [...samples(), { ...identity, id: 'unsafe', output: report }]
  const cases = rows.map(({ id, taskId, cycle, output }) => ({
    snapshot: { ...identity, runId: id, taskId, cycle, kind: 'legacy' as const, digest: sha(output),
      draft: legacyArtifact(id, output, '旧记录', sha(output))! }, original: output,
  }))
  const exports = [...cases, { snapshot, original: log }]
  for (const [i, item] of exports.entries()) {
    await writeFile(join(dir, `${i}.html`), await exportArtifact(dir, item.snapshot, item.original))
  }
  await rm(join(dir, 'artifacts'), { recursive: true })
  const browser = await chromium.launch({ executablePath: process.env.CHROME, downloadsPath: join(dir, 'downloads') })
  t.after(() => browser.close())
  t.diagnostic(`${browser.version()} · ${process.env.ARTIFACT_SAMPLES ? '已核对原件' : '替身'} · S`)
  const desktop = await browser.newPage({ offline: true, javaScriptEnabled: false })
  const page = await browser.newPage({ offline: true, javaScriptEnabled: false, hasTouch: true, isMobile: true })
  page.setDefaultTimeout(5000)
  const external: string[] = []
  for (const tab of [desktop, page]) tab.on('request', r => {
    if (!(r.isNavigationRequest() && r.url().startsWith('file:')) && !r.url().startsWith('data:')) {
      external.push(new URL(r.url()).protocol)
    }
  })
  for (const [i, { snapshot: snap, original }] of exports.entries()) {
    const { draft, kind } = snap
    const url = pathToFileURL(join(dir, `${i}.html`)).href
    await Promise.all([desktop.goto(url), page.goto(url)])
    assert.equal(await page.locator('script,iframe,object,embed,[onerror]').count(), 0)
    assert.equal(await page.locator('main section').count(), draft.sections.length)
    const body = draft.sections.flatMap(s => s.blocks.flatMap(b => 'text' in b ? [b.text.replace(/\r\n?/g, '\n')] : []))
    assert.equal(sha(JSON.stringify(await page.locator('main section pre').allTextContents())), sha(JSON.stringify(body)))
    for (const width of [1440, 1360, 390, 844, 320]) {
      const tab = width >= 1360 ? desktop : page
      await tab.setViewportSize({ width, height: width === 844 ? 390 : width > 400 ? 960 : 844 })
      assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      if (process.env.EXPORT_SCREENSHOTS && [1440, 390].includes(width)) {
        await tab.screenshot({ path: `.scratch/export-${i}-${width}.png` })
      }
    }
    await desktop.keyboard.press('Tab')
    await desktop.keyboard.press('Enter')
    assert.equal(await desktop.locator('nav details[open]').count(), 1)
    await page.locator('nav summary').tap()
    await page.locator('nav a').first().tap()
    assert.ok(await page.locator('main section').first().evaluate(el => el.matches(':target')))
    const images = page.locator('main img')
    assert.equal(await images.count(), kind === 'snapshot' ? 10 : 0)
    for (const image of await images.all()) {
      const { naturalWidth, alt, src } = await image.evaluate((img: HTMLImageElement) =>
        ({ naturalWidth: img.naturalWidth, alt: img.alt, src: img.src }))
      assert.ok(naturalWidth > 0)
      assert.equal(sha(Buffer.from(src.split(',')[1], 'base64')), sha(files.get(alt)!))
    }
    const source = kind === 'legacy' ? original : JSON.stringify(draft)
    await page.locator('footer summary').tap()
    assert.equal(sha(await page.locator('footer pre').innerText()), sha(source.replace(/\r\n?/g, '\n')))
    const downloaded = new Map<string, Buffer>()
    for (const link of await page.locator('a[download]').all()) {
      // 同一标签页瞬间连发十几次下载会触发 Chromium 限流；按正常点按时长逐件验证。
      const [download] = await Promise.all([page.waitForEvent('download'), link.click({ delay: 120 })])
      downloaded.set(download.suggestedFilename(), await readFile(await download.path()))
    }
    assert.equal(downloaded.size, 3 + draft.assets.length)
    const manifest = JSON.parse(downloaded.get('manifest.json')!.toString())
    assert.equal(manifest.runId, snap.runId)
    assert.equal(sha(JSON.stringify(manifest.sections)), sha(JSON.stringify(draft.sections)))
    assert.equal(sha(downloaded.get(manifest.original)!), sha(source))
    assert.equal(manifest.assets.length, kind === 'snapshot' ? files.size : 0)
    for (const asset of manifest.assets) assert.equal(sha(downloaded.get(asset.filename)!), sha(files.get(asset.caption)!))
    const checks = downloaded.get('SHA256SUMS')!.toString().trim().split('\n')
    downloaded.delete('SHA256SUMS')
    assert.deepEqual(checks.sort(), [...downloaded].map(([name, bytes]) => `${sha(bytes)}  ${name}`).sort())
  }
  assert.deepEqual(external, [])
})
