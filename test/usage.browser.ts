import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

test('usage stays collapsed without fetching, loads relative to the instance and fits a narrow panel', { timeout: 15000 }, async t => {
  const bundle = await build({ write: false, bundle: true, jsx: 'automatic', outdir: 'memory',
    stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
      import { createRoot } from 'react-dom/client'
      import { Usage } from './web/Usage.tsx'
      const root = createRoot(document.body)
      window.show = (id, active) => root.render(<Usage kind="run" id={id} active={active} />)
      window.show('one', false)` } })
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 300, height: 800 } })
  page.setDefaultTimeout(3500)
  const requests: string[] = []
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/instance/') return route.fulfill({ contentType: 'text/html', body: '<body></body>' })
    requests.push(path)
    const single = { recorded: 1, count: 1, total: 107, input: 35, output: 7, cacheRead: 60, cacheWrite: 5,
      elapsed: 1500, replies: 1, compactions: 0, context: 107, window: 100000, cost: null, hitRate: 0.6 }
    return route.fulfill({ json: { single, reused: true, session: { ...single, total: 214 },
      task: { ...single, total: 321, cost: 0.000014, estimated: true } } })
  })
  await page.goto('http://127.0.0.1/instance/')
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.css'))!.text })
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.js'))!.text })
  const summary = page.getByText('用量统计')
  await summary.waitFor()
  assert.deepEqual(requests, [])
  await summary.click()
  await page.getByText('60%', { exact: true }).waitFor()
  assert.deepEqual(requests, ['/instance/api/usage/run/one'])
  assert.match(await page.locator('dl').innerText(), /费用\s*未知/)
  await page.getByRole('button', { name: '本会话' }).click()
  await page.getByText('214', { exact: true }).waitFor()
  await page.getByRole('button', { name: '整项工作' }).click()
  await page.getByText('321', { exact: true }).waitFor()
  await page.getByText('费用（估算）').waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await summary.click()
  await page.locator('dl').waitFor({ state: 'detached' })
  await page.evaluate(`window.show('two', true)`)
  await summary.click()
  await page.getByText('60%', { exact: true }).waitFor()
  assert.deepEqual(requests, ['/instance/api/usage/run/one', '/instance/api/usage/run/two'])
})
