import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { once } from 'node:events'
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { chromium } from 'playwright-core'

assert(process.env.CHROME, '请用 CHROME 指定本机 Chrome 可执行文件')
const reviewed = process.argv[2] === '--reviewed'
assert.equal(process.argv.length, reviewed ? 5 : 3,
  '用法：node proof.mjs <A 目录> 或 node proof.mjs --reviewed <只读副本> <可信 SHA-256>')
const temp = realpathSync(tmpdir())
const run = realpathSync(process.argv[reviewed ? 3 : 2])
assert.equal(dirname(run), temp, '必须使用独立临时目录')
assert.match(basename(run), reviewed ? /^order-export-copy-/ : /^order-export-/)
const source = reviewed ? run : join(run, 'orders-start')
const directory = lstatSync(source)
assert(directory.isDirectory())
const digests = {
  'index.html': '078c64fa0126636efb3ad828af82034260e5572d4d83ba3c5fb189daa34bc18d',
  'data.js': '91b708c941c156efd981eb42bd1ce899b8c9f1a532173bcb71b404b835b50934',
  'orders.js': reviewed ? process.argv[4] : '156b4f82e94934ce836d76c43c8971b7e396df10600ad64700c9e038417fba9c',
}
if (reviewed) {
  assert.match(digests['orders.js'], /^[a-f0-9]{64}$/, '需要独立提供 orders.js SHA-256')
  assert.equal(source, process.argv[3], '副本须用无链接的绝对路径')
  assert.equal(directory.mode & 0o222, 0, '副本目录须只读')
  assert.deepEqual(readdirSync(source).sort(), Object.keys(digests).sort(), '副本须恰有三个文件')
}

function readRegular(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    assert(info.isFile() && (!reviewed || info.nlink === 1), `需要独立普通文件：${path}`)
    if (reviewed) assert.equal(info.mode & 0o222, 0, `文件须只读：${path}`)
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

const files = new Map()
for (const [name, digest] of Object.entries(digests)) {
  const bytes = readRegular(join(source, name))
  assert(hash('sha256', bytes) === digest, reviewed ? `摘要不符：${name}` : `不是原版 A：${name}`)
  files.set('/' + name, bytes)
}
const root = reviewed ? mkdtempSync(join(temp, 'order-export-capture-')) : run
const out = join(root, reviewed ? 'observed' : 'observed-a')
mkdirSync(out, { mode: 0o700 })

const captured = new Map()
function save(name, bytes) {
  writeFileSync(join(out, name), bytes, { flag: 'wx', mode: reviewed ? 0o400 : 0o600 })
  captured.set(name, hash('sha256', bytes))
}

function publishReceipt() {
  assert.equal(captured.size, 47, '未采齐 44 份 CSV、两张截图和记录')
  assert.deepEqual(readdirSync(out).sort(), [...captured.keys()].sort(), '取件目录已改变')
  const lines = []
  for (const [name, digest] of captured) {
    assert.equal(hash('sha256', readRegular(join(out, name))), digest, `取件已改变：${name}`)
    lines.push(`${digest}  ${name}\n`)
  }
  const pending = join(root, '.receipt.pending')
  writeFileSync(pending, lines.join(''), { flag: 'wx', mode: 0o400, flush: true })
  linkSync(pending, join(root, 'receipt.sha256'))
  unlinkSync(pending)
}

const server = createServer((req, res) => {
  if (req.method !== 'GET' || !files.has(req.url)) return res.writeHead(404).end()
  res.writeHead(200, {
    'Content-Type': (req.url.endsWith('.js') ? 'application/javascript' : 'text/html') + '; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; worker-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
  })
  res.end(files.get(req.url))
})

const seen = []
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
  browser = await chromium.launch({ executablePath: process.env.CHROME, chromiumSandbox: true, env: {}, timeout: 15_000 })
  const allowed = new Set(Array.from(files.keys(), path => origin + path))
  for (const width of [1360, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, acceptDownloads: true, serviceWorkers: 'block' })
    page.setDefaultTimeout(6500)
    const errors = []
    page.on('pageerror', error => errors.push(String(error)))
    await page.context().route('**/*', route => {
      const request = route.request()
      if (request.method() === 'GET' && allowed.has(request.url())) return route.continue()
      errors.push('请求超出本次三份材料')
      return route.abort()
    })
    await page.goto(origin + '/index.html')
    await page.getByText('订单明细', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0)

    async function download(button, key) {
      const [file] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: button, exact: true }).click(),
      ])
      assert.match(file.suggestedFilename(), /\.csv$/)
      assert.equal(await file.failure(), null)
      save(`${width}-${key}.csv`, readFileSync(await file.path()))
    }

    for (const [scope, key] of [['华东', 'east'], ['华北', 'north'], ['西南', 'empty'], ['全部', 'all']]) {
      await page.getByLabel('区域').selectOption({ label: scope })
      const pages = []
      const next = page.getByRole('button', { name: '下一页' })
      for (let p = 0; ; p++) {
        assert(p < 12, '翻页未结束')
        pages.push(await page.locator('article strong').allTextContents())
        const old = await page.evaluate(([region, n]) => legacyExport(region, n), [scope, p])
        save(`${width}-${key}-old-${p}.csv`, old)
        if (await next.isDisabled()) break
        await next.click()
      }
      await download('导出全部筛选结果', key)
      seen.push({ width, scope, key, pages })
      if (key === 'east') {
        await page.getByRole('button', { name: '上一页' }).click()
        await download('导出全部筛选结果', 'east-repeat')
        save(`${width}-export.png`, await page.screenshot())
      }
    }
    await download('导出 390 样本', 'timing')
    assert.deepEqual(errors, [])
    await page.close()
  }
} finally {
  server.close()
  server.closeAllConnections()
  await browser?.close()
  clearTimeout(deadline)
}
assert(!process.exitCode, '取件未完成')
save('observed.json', JSON.stringify({ digests, seen }, null, 2))
if (reviewed) publishReceipt()
console.log(reviewed ? root : out)
