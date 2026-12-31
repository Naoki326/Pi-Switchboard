import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

export async function component(script: string, assets = new Map<string, Buffer>()) {
  const { outputFiles } = await build({ stdin: { contents: script, resolveDir: process.cwd(), loader: 'tsx' },
    bundle: true, minify: true, jsx: 'automatic', write: false, outdir: 'dist' })
  const prefix = '/' + randomUUID() + '/'
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || !req.url?.startsWith(prefix)) return res.writeHead(404).end()
    const path = req.url.slice(prefix.length)
    if (!path) return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'" })
      .end('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="page.css"><main></main><script src="page.js"></script>')
    if (path === 'page.js' || path === 'page.css') {
      const ext = path.slice(4)
      return res.writeHead(200, { 'Content-Type': ext === '.js' ? 'application/javascript' : 'text/css' })
        .end(outputFiles.find(file => file.path.endsWith(ext))!.contents)
    }
    const bytes = assets.get(path)
    if (!bytes) return res.writeHead(404).end()
    res.writeHead(200, { 'Content-Type': path.endsWith('.webp') ? 'image/webp' : 'image/png', 'Cache-Control': 'no-store' }).end(bytes)
  })
  const browser = await chromium.launch({ executablePath: process.env.CHROME, timeout: 10000 })
  const close = async () => { server.close(); server.closeAllConnections(); await browser.close() }
  const expiry = setTimeout(close, 180000)
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('no test port')
    const url = `http://127.0.0.1:${address.port}${prefix}`
    const errors: string[] = []
    return { browser, errors, async open(width: number) {
      const page = await browser.newPage({ viewport: { width, height: width === 1440 ? 960 : width === 320 ? 568 : 844 },
        hasTouch: width < 500, isMobile: width < 500 })
      page.setDefaultTimeout(4000)
      page.on('pageerror', error => errors.push(error.name))
      page.on('request', req => { if (!req.url().startsWith(url) || req.method() !== 'GET') errors.push('unexpected request') })
      await page.goto(url)
      return page
    }, async close() { clearTimeout(expiry); await close() } }
  } catch (error) { clearTimeout(expiry); await close(); throw error }
}
