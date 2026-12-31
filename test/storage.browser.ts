import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'

const entry = 'https://storage.invalid/switchboard/'
const report = {
  at: '2026-12-30T09:12:00.000Z', development: 2 ** 30, releases: 3 * 2 ** 20, backups: 2048,
  reclaimable: 1536, items: 3, backupItems: 1, protectedBackups: 2, removed: 0,
}

async function open(t: test.TestContext, width: number) {
  const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: width === 320 ? 568 : 900 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(6000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const posts: { path: string; body: unknown }[] = []
  const data = {
    steward: '周序', busy: false,
    policy: { backupDays: null, failedDays: null } as { backupDays: number | null; failedDays: number | null },
    report: null as null | (typeof report & { error?: string }),
  }
  // 使用统一构建产物，所有请求就地响应；不启动服务，也不转发未匹配的请求。
  await page.route('**/*', route => {
    const req = route.request()
    if (!req.url().startsWith(entry)) return route.abort()
    const path = req.url().slice(entry.length)
    if (req.method() === 'POST') {
      posts.push({ path, body: req.postDataJSON() })
      if (path === 'api/storage/policy') data.policy = req.postDataJSON()
      else if (path === 'api/storage/scan') data.report = report
      else if (path === 'api/storage/clean') data.report = { ...report, items: 0, reclaimable: 0, removed: 987 }
      else return route.abort()
      return route.fulfill({ json: data })
    }
    if (!path) return route.fulfill({ path: 'dist/index.html' })
    if (['app.js', 'app.css', 'favicon.svg'].includes(path) || /^chunk-[A-Z0-9]+\.js$/.test(path)) return route.fulfill({ path: 'dist/' + path })
    if (path === 'api/desk') return route.fulfill({ json: { tasks: [], agents: [], projects: [] } })
    if (path === 'api/mail' || path === 'api/models') return route.fulfill({ json: [] })
    if (path === 'api/capabilities') return route.fulfill({ json: {
      settings: { defaultModel: null, thinking: 'auto', compaction: true, retry: true, instructions: '' },
      network: { mode: 'system' }, skills: [], services: [],
    } })
    if (path === 'api/storage') return route.fulfill({ json: data })
    return route.abort()
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const backup = page.getByLabel('备份保留天数', { exact: true })
  const failed = page.getByLabel('失败发布副本保留天数', { exact: true })
  const fits = async () => assert.ok(await page.evaluate(() =>
    [...document.querySelectorAll('html,.cap-nav,.storage,.storage .panel,dialog[open]')].every(el =>
      el.scrollWidth <= el.clientWidth + 1 || (el.matches('.cap-nav') && innerWidth < 960 &&
        getComputedStyle(el).overflowX === 'auto' && el.getBoundingClientRect().right <= innerWidth))))
  return { page, data, posts, errors, button, dialog, backup, failed, fits }
}

for (const width of [1280, 320]) test(`存储：扫描、确认策略、按已保存预览回收和停用 · ${width}px`, async t => {
  const { page, button, dialog, backup, failed, fits, errors, posts } = await open(t, width)
  await page.goto(entry + '#capabilities')
  await button('存储').click()
  await page.getByText(/尚未巡检/).waitFor()
  assert.equal(page.url(), entry + '#capabilities/storage')
  assert.ok(await button('手动清理').isDisabled())
  const text = await page.locator('.storage').innerText()
  for (const term of ['每天空闲', '周序', '逻辑字节', '旧成功副本', '手工备份', '最近一份有效发布备份', '日志', '历史版本']) assert.ok(text.includes(term), text)
  await fits()
  for (const value of ['-1', '1.5', 'abc']) {
    await backup.fill(value)
    assert.ok(await button('保存策略').isDisabled())
    assert.match(await page.getByRole('alert').innerText(), /非负整数/)
  }
  await backup.fill('0')
  await button('保存策略').click()
  assert.match(await dialog.innerText(), /保留 0 天，失败发布副本不清理[\s\S]*下次巡检[\s\S]*自动删除/)
  await fits()
  await button('取消').click()
  assert.deepEqual(posts, [])
  await button('保存策略').click()
  await button('确认保存').click()
  await button('停用策略').waitFor()
  assert.deepEqual(posts, [{ path: 'api/storage/policy', body: { backupDays: 0, failedDays: null } }])
  await page.reload()
  await backup.waitFor()
  assert.equal(await backup.inputValue(), '0')
  assert.equal(await failed.inputValue(), '')
  await failed.fill('5')
  await button('手动扫描').click()
  await page.getByText('3 项，预计可回收 1.5 KiB').waitFor()
  assert.deepEqual(posts[1], { path: 'api/storage/scan', body: {} })
  assert.equal(await page.locator('.storage time').getAttribute('datetime'), report.at)
  assert.deepEqual(await page.locator('.storage dd').allTextContents(), ['1 GiB', '3 MiB', '2 KiB'])
  assert.match(await page.locator('.storage').innerText(), /保留 2 份备份/)
  await fits()
  await button('手动清理').click()
  assert.match(await dialog.innerText(), /3 项，预计可回收 1.5 KiB[\s\S]*不可撤销[\s\S]*失败发布副本不清理/)
  assert.match(await dialog.innerText(), /临时文件或目录 2 项，发布备份 1 份/)
  assert.ok(await button('取消').evaluate(el => document.activeElement === el))
  await fits()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(posts.length, 2)
  await button('手动清理').click()
  await button('确认清理').click()
  await page.getByText(/上次操作实际回收 987 B/).waitFor()
  assert.deepEqual(posts[2], { path: 'api/storage/clean', body: { at: report.at } })
  assert.ok(await button('手动清理').isDisabled())
  assert.equal(await failed.inputValue(), '5')
  await backup.fill('')
  await button('保存策略').click()
  await button('确认保存').click()
  await page.getByText(/已保存：发布备份不清理，失败发布副本保留 5 天/).waitFor()
  assert.deepEqual(posts[3], { path: 'api/storage/policy', body: { backupDays: null, failedDays: 5 } })
  await button('停用策略').click()
  assert.match(await dialog.innerText(), /停用后不再按天数清理/)
  assert.equal(posts.length, 4)
  await button('确认保存').click()
  await button('停用策略').waitFor({ state: 'hidden' })
  assert.equal(await failed.inputValue(), '')
  assert.deepEqual(posts.slice(4), [{ path: 'api/storage/policy', body: { backupDays: null, failedDays: null } }])
  assert.deepEqual(errors, [])
})

test('存储：加载失败重试、维护忙、巡检异常与请求中的防重复操作', async t => {
  const { page, data, button, backup, errors, posts } = await open(t, 320)
  await page.route('**/api/storage', route => route.fulfill({ status: 503, body: '存储服务不可用' }), { times: 1 })
  await page.goto(entry + '#capabilities/storage')
  await page.getByText(/存储服务不可用/).waitFor()
  data.busy = true
  data.report = report
  await button('重新加载存储').click()
  await button('刷新状态').waitFor()
  assert.ok(await button('手动扫描').isDisabled() && await button('手动清理').isDisabled() && await backup.isDisabled())
  data.busy = false
  data.report = { ...report, error: '未能读取备份' }
  await button('刷新状态').click()
  await page.getByText(/未能读取备份/).waitFor()
  assert.ok(await button('手动清理').isDisabled())
  const scan = Promise.withResolvers<void>()
  await page.route('**/api/storage/scan', async route => { await scan.promise; await route.fallback() }, { times: 1 })
  await button('手动扫描').click()
  await button('扫描中…').waitFor()
  assert.ok(await button('扫描中…').isDisabled() && await backup.isDisabled())
  scan.resolve()
  await page.getByText('扫描完成。').waitFor()
  await page.route('**/api/storage/clean', route => route.fulfill({ status: 409, body: '预览已失效，请重新扫描' }), { times: 1 })
  await button('手动清理').click()
  await button('确认清理').click()
  await page.getByText(/预览已失效/).waitFor()
  assert.ok(await button('手动扫描').isEnabled())
  assert.deepEqual(posts, [{ path: 'api/storage/scan', body: {} }])
  assert.deepEqual(errors, [])
})
