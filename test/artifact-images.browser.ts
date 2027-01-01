import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Locator } from 'playwright-core'
import { historicalDeliveries } from './historical-deliveries.ts'
import { launch, prepare } from './fixture.ts'

async function decodedWidth(image: Locator) {
  const img = await image.elementHandle()
  await img.evaluate(el => el.scrollIntoView({ block: 'center' }))
  await image.page().waitForFunction(el => el instanceof HTMLImageElement && el.complete, img, { timeout: 5000 })
  return img.evaluate(async (el: HTMLImageElement) => {
    await el.decode()
    return el.naturalWidth
  })
}

test('成果插图、表格里的路径和图片链接读取各自的快照，不加载外部图片或未交付文件', async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId, agentId } = await prepare(app)
  const { id } = await app.request('/tasks', { projectId, agentId, goal: '复核画面' })
  const root = crypto.randomUUID()
  const repo = join(app.dir, 'development', root)
  mkdirSync(join(repo, 'shots'), { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '--git-dir=.', '--work-tree=.', ...args], { encoding: 'utf8' }).trim()
  git('init', '-q')
  const base = git('write-tree')
  const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  const entry = app.url + '/switchboard/'
  const unexpected: string[] = []
  await page.route('**/*', route => {
    const url = route.request().url()
    if (!url.startsWith(entry)) { unexpected.push(url); return route.abort() }
    return route.continue({ url: app.url + '/' + url.slice(entry.length) })
  })
  const file = 'shots/截图 1.png'
  const output = ['![桌面入口](shots/%E6%88%AA%E5%9B%BE%201.png)', '[手机截图](<./shots/截图 1.png>)',
    '| 阶段 | 画面 |\n|---|---|\n| 行走 | `shots/截图 1.png` |', '截图：shots/phone.png',
    '![未保存](missing.png)', '![外部](https://tracker.invalid/hidden.png)', '![越界](../hidden.png)',
    '```text\nshots/phone.png\n```'].join('\n\n')
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  const versions = []
  try {
    for (const width of [32, 48]) {
      const png = Buffer.from(await page.evaluate(w => {
        const canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = 20
        return canvas.toDataURL().split(',')[1]
      }, width), 'base64')
      for (const name of [file, 'shots/phone.png', 'hidden.png']) writeFileSync(join(repo, name), png)
      writeFileSync(join(repo, 'bad.png'), '<html>not an image</html>')
      git('add', 'shots', 'hidden.png', 'bad.png')
      const tree = git('write-tree')
      const run: string = versions.length ? crypto.randomUUID() : root
      const now = new Date().toISOString()
      db.prepare(`INSERT INTO runs(id,taskId,requestId,executor,agentId,status,startedAt,endedAt,output,access,revision)
        VALUES(?,?,?,'北辰',?,'succeeded',?,?,?,'develop',?)`).run(run, id, run, agentId, now, now, output, tree)
      const diff = ['-c', 'core.quotePath=false', 'diff', base, tree]
      const files = git(...diff, '--name-only', '--', 'shots', 'bad.png').split('\n')
      const patch = git(...diff, '--binary', '--', 'shots', 'bad.png')
      db.prepare('INSERT INTO revisions VALUES(?,?)').run(run, JSON.stringify({ root, tree, base, files, patch }))
      historicalDeliveries(db, [run])
      versions.push({ run, width, png })
    }
  } finally { db.close() }
  for (const { run, width, png } of versions) {
    await page.goto(entry + '#desk/' + id + '/' + run)
    await page.getByRole('button', { name: '打开阅览器' }).click()
    const reader = page.getByRole('dialog', { name: '成果阅览器' })
    const report = reader.locator('.art-body .report')
    await report.getByText('行走', { exact: true }).waitFor({ timeout: 5000 })
    const images = report.locator('img')
    assert.equal(await images.count(), 4)
    const widths = []
    for (const image of await images.all()) widths.push(await decodedWidth(image))
    assert.deepEqual(widths, [width, width, width, width])
    await report.getByText(/missing\.png/).waitFor()
    await images.first().click()
    const preview = page.getByRole('dialog', { name: /图片/ })
    await preview.waitFor()
    await page.keyboard.press('Escape')
    await preview.waitFor({ state: 'hidden' })
    await page.keyboard.press('Escape')
    await reader.waitFor({ state: 'hidden' })
    const changes = page.locator('.art-site .delivery-code')
    await changes.locator('summary').getByText(file).click()
    assert.equal(await decodedWidth(changes.locator('img')), width)
    const get = (path: string) => fetch(app.url + '/api/runs/' + run + '/image?path=' + encodeURIComponent(path))
    const result = await get(file)
    assert.equal(result.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), png)
    for (const path of ['hidden.png', 'bad.png', 'missing.png', '../hidden.png', '/etc/passwd', 'shots/../hidden.png']) {
      assert.equal((await get(path)).status, 404, path)
    }
  }
  assert.deepEqual(unexpected, [])
})
