import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { chromium } from 'playwright-core'

assert(process.env.CHROME, '请用 CHROME 指定本机 Chrome 可执行文件')
assert.equal(process.argv.length, 3, '用法：node proof.mjs <source.py 打印的目录>')
const run = realpathSync(process.argv[2])
assert.equal(dirname(run), realpathSync(tmpdir()))
assert.match(basename(run), /^order-export-/)
const source = join(run, 'orders-start')
assert(lstatSync(source).isDirectory())
const out = join(run, 'observed-a')
const digests = {
  'index.html': '078c64fa0126636efb3ad828af82034260e5572d4d83ba3c5fb189daa34bc18d',
  'data.js': '91b708c941c156efd981eb42bd1ce899b8c9f1a532173bcb71b404b835b50934',
  'orders.js': '156b4f82e94934ce836d76c43c8971b7e396df10600ad64700c9e038417fba9c',
}
const files = new Map()
for (const [name, digest] of Object.entries(digests)) {
  const path = join(source, name)
  assert(lstatSync(path).isFile())
  const bytes = readFileSync(path)
  assert.equal(hash('sha256', bytes), digest, `不是原版 A：${name}`)
  files.set('/' + name, bytes)
}
mkdirSync(out)

const server = createServer((req, res) => {
  if (req.method !== 'GET' || !files.has(req.url)) return res.writeHead(404).end()
  res.writeHead(200, {
    'Content-Type': (req.url.endsWith('.js') ? 'application/javascript' : 'text/html') + '; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'",
  })
  res.end(files.get(req.url))
})

let browser
const deadline = setTimeout(() => {
  console.error('Chrome 取件超过 60 秒')
  process.exitCode = 1
  setTimeout(() => process.exit(1), 5000).unref()
  browser?.close()
  server.close()
  server.closeAllConnections()
}, 60_000)
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROME, chromiumSandbox: true, timeout: 15_000 })
  const seen = []
  for (const width of [1360, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, acceptDownloads: true, serviceWorkers: 'block' })
    page.setDefaultTimeout(6500)
    const errors = []
    page.on('pageerror', error => errors.push(String(error)))
    await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort())
    await page.goto(origin + '/index.html')
    await page.getByText('订单明细', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0)

    async function download(button, key) {
      const [file] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: button, exact: true }).click(),
      ])
      assert.match(file.suggestedFilename(), /\.csv$/)
      await file.saveAs(join(out, `${width}-${key}.csv`))
      assert.equal(await file.failure(), null)
    }

    for (const [scope, key] of [['华东', 'east'], ['华北', 'north'], ['西南', 'empty'], ['全部', 'all']]) {
      await page.getByLabel('区域').selectOption({ label: scope })
      const pages = []
      const next = page.getByRole('button', { name: '下一页' })
      for (let p = 0; ; p++) {
        assert(p < 12, '翻页未结束')
        pages.push(await page.locator('article strong').allTextContents())
        const old = await page.evaluate(([region, n]) => legacyExport(region, n), [scope, p])
        writeFileSync(join(out, `${width}-${key}-old-${p}.csv`), old)
        if (await next.isDisabled()) break
        await next.click()
      }
      await download('导出全部筛选结果', key)
      seen.push({ width, scope, key, pages })
      if (key === 'east') {
        await page.getByRole('button', { name: '上一页' }).click()
        await download('导出全部筛选结果', 'east-repeat')
        await page.screenshot({ path: join(out, `${width}-export.png`) })
      }
    }
    await download('导出 390 样本', 'timing')
    assert.deepEqual(errors, [])
    await page.close()
  }
  writeFileSync(join(out, 'observed.json'), JSON.stringify({ digests, seen }, null, 2))
  console.log(out)
} finally {
  server.close()
  server.closeAllConnections()
  await browser?.close()
  clearTimeout(deadline)
}
