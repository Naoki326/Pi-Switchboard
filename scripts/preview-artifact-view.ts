import { basename, resolve } from 'node:path'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import type { check } from './check-artifact-view.ts'

const origin = 'https://preview.invalid/'
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="artifact-view-page.css"><style>body{margin:0}main{height:100vh}</style>
<main class="art-page"></main><script src="artifact-view-page.js"></script>`

export async function preview({ choices, sources, draft, assets }: Awaited<ReturnType<typeof check>>) {
  // Only trusted host entry points go through esbuild. The package is a JSON response, never a script URL.
  const { outputFiles } = await build({ absWorkingDir: resolve(import.meta.dirname, '..'),
    entryPoints: ['scripts/artifact-view-page.tsx', 'web/views/view-worker.ts'], bundle: true, minify: true,
    write: false, outdir: 'dist', jsx: 'automatic', target: 'es2022', loader: { '.wasm': 'binary' } })
  const host = new Map(outputFiles.map(f => [origin + basename(f.path), Buffer.from(f.contents)]))
  const browser = await chromium.launch({ executablePath: process.env.CHROME, timeout: 8000 })
  const previews = []
  try {
    for (const choice of choices) {
      const { view, projection } = choice
      const url = `${origin}views/${view.id}?run=preview&viewDigest=${view.digest}`
      const module = sources.get(view.id)
      const ref = draft.projections![projection].dataRef
      const resources = new Map<string, { body: Buffer; contentType: string }>()
      for (const { id, mediaType } of draft.assets) {
        const body = assets.get(id)
        if (body && (mediaType === 'image/png' || 'assetId' in ref && ref.assetId === id)) {
          resources.set(origin + 'assets/' + encodeURIComponent(id), { body, contentType: mediaType })
        }
      }
      for (const width of [390, 1440, 320, 1360]) {
        const started = performance.now()
        const page = await browser.newPage({ viewport: { width, height: width === 320 ? 568 : width === 390 ? 844 : 960 },
          hasTouch: width < 500, isMobile: width < 500, serviceWorkers: 'block', offline: true })
        let error: string | undefined, decodedImages: number | undefined
        page.on('pageerror', () => { error = 'page' })
        try {
          page.setDefaultTimeout(5000)
          await page.route('**/*', route => {
            const request = route.request()
            const path = request.url()
            if (path === origin) return route.fulfill({ contentType: 'text/html', body: html })
            if (path === origin + 'input') return route.fulfill({ json: { draft, choice } })
            if (path === url) return route.fulfill({ json: { ...view, module } })
            const resource = resources.get(path)
            if (resource && request.resourceType() === (resource.contentType === 'image/png' ? 'image' : 'fetch')) {
              return route.fulfill(resource)
            }
            const body = host.get(path)
            if (body) return route.fulfill({ body, contentType: path.endsWith('.css') ? 'text/css' : 'application/javascript' })
            error = path.startsWith(origin + 'assets/') ? 'resource' : 'unexpected-request'
            return route.abort()
          })
          await page.goto(origin)
          const result = await page.locator('main[data-ready],main[data-error]').evaluate(el => ({
            error: el.getAttribute('data-error'), images: el.getAttribute('data-ready'),
          }))
          error ??= result.error ?? undefined
          if (!error) decodedImages = Number(result.images)
        } catch { error ??= 'timeout' } finally { await page.close() }
        previews.push({ id: view.id, projection, width, error, decodedImages, ms: performance.now() - started })
      }
    }
    return previews
  } finally { await browser.close() }
}
