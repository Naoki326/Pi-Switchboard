// Run only through Workspace.command on macOS.
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { openSync, readdirSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { once } from 'node:events'
import { chromium } from 'playwright-core'

assert.ok(process.env.CHROME, '缺少工作区浏览器 CHROME')
const delivery = process.argv[2] === 'delivery'
// Serve only the current build and an empty test desk, never a host service.
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']], ['/app.css', ['app.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']], ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
])
if (delivery) for (const file of readdirSync('dist')) {
  if (/^chunk-[A-Z0-9]+\.js$/.test(file)) assets.set('/' + file, [file, 'text/javascript'])
}
const server = http.createServer((req, res) => {
  if (delivery) {
    const asset = assets.get(req.url)
    if (asset) return res.writeHead(200, { 'Content-Type': asset[1] }).end(readFileSync('dist/' + asset[0]))
    if (req.url === '/api/desk' || req.url === '/api/mail') {
      const data = req.url === '/api/desk' ? { lab: true, tasks: [], projects: [], agents: [] } : []
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    }
    return res.writeHead(404).end()
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.end(`<!doctype html><html lang="zh-CN"><style>
    body{background:#eff6fa;color:#10354a;font:26px 'Heiti SC',sans-serif;padding:32px}
    button{border:none;border-radius:12px;background:#09665c;color:white;font:inherit;padding:12px 22px}
    </style><h2>工作台 · 网页验证</h2><button onclick="this.textContent='已完成交互'">查看结果</button>`)
})
server.listen('page.sock')
await once(server, 'listening')
try {
  const browser = await chromium.launchPersistentContext('', { executablePath: process.env.CHROME, timeout: 6000,
    viewport: delivery ? { width: 960, height: 640 } : { width: 540, height: 260 },
    args: ['--disable-gpu', '--in-process-gpu', '--single-process', `--browser-subprocess-path=${process.env.CHROME}`] })
  try {
    const page = browser.pages()[0]
    page.setDefaultTimeout(2500)
    if (process.argv[2] === 'deny') {
      const { peer, url, marker } = JSON.parse(readFileSync('targets.json'))
      assert.throws(() => openSync(process.env.CHROME, 'r+'), { code: 'EPERM' })
      assert.throws(() => readFileSync(marker), { code: 'EPERM' })
      for (const target of [{ path: peer }, { host: '127.0.0.1', port: Number(new URL(url).port) }, { host: '192.0.2.1', port: 443 }]) {
        const socket = net.connect(target)
        try { await assert.rejects(once(socket, 'connect'), { code: 'EPERM' }) } finally { socket.destroy() }
      }
      // No interception for these navigations: exercise the browser's own transport.
      for (const target of [url, 'http://192.0.2.1/', pathToFileURL(marker).href]) {
        await assert.rejects(page.goto(target), /net::ERR_/)
      }
      console.log('DENIED host, external, login, peer')
    }
    await page.route('**/*', async route => {
      const url = new URL(route.request().url())
      if (url.origin !== 'http://preview.invalid') return route.abort()
      const response = await new Promise((resolve, reject) => http.get({ socketPath: 'page.sock', path: url.pathname, agent: false }, resolve).on('error', reject))
      const chunks = []
      for await (const chunk of response) chunks.push(chunk)
      await route.fulfill({ status: response.statusCode, contentType: response.headers['content-type'], body: Buffer.concat(chunks) })
    })
    await page.goto('http://preview.invalid/')
    if (delivery) {
      await page.getByRole('link', { name: '项目工作', exact: true }).click()
      const directory = page.getByRole('complementary', { name: '工作范围' })
      await directory.getByRole('heading', { name: '工作范围' }).waitFor()
      assert.equal(new URL(page.url()).hash, '#desk')
      await directory.getByRole('link', { name: /^独立工作/ }).click()
      await page.getByRole('heading', { name: '独立工作', exact: true }).waitFor()
    } else {
      await page.getByText('查看结果').click()
      await page.getByText('已完成交互').waitFor()
    }
    await page.screenshot({ path: 'evidence/preview.png' })
    console.log(browser.browser().version(), await page.locator('body').innerText())
    if (process.argv[2] === 'hold') {
      const session = await browser.browser().newBrowserCDPSession()
      const { processInfo } = await session.send('SystemInfo.getProcessInfo')
      console.log(`READY:${process.pid},${processInfo.find(p => p.type === 'browser').id}`)
      await once(server, 'close')
    }
  } finally { await browser.close() }
} finally { server.close() }
