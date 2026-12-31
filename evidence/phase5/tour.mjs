import { chromium } from 'playwright-core'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'

const root = resolve(process.argv[2] || '.')
const output = resolve(process.argv[3] || '.scratch/phase5-tour')
const { launch } = await import(`${root}/test/fixture.ts`)
const { populate } = await import(`${root}/test/scenario.ts`)
const browser = await chromium.launch({ executablePath: process.env.CHROME })
const app = await launch()
const errors = [], results = []
try {
  const { review, orders, QA } = await populate(app)
  await app.request('/tasks', { goal: '复查跨项目配置与失败后恢复流程 ' + 'LongIdentifier'.repeat(8) })
  const routes = {
    home: '.today-heading', desk: '.work-library', [`desk/${review.id}`]: '.workspace',
    [`project/${orders.id}`]: '.work-library', events: '.work-library', archive: '.work-library',
    mail: '.companion', agents: '.guild', [`agents/${QA.id}`]: '.member-detail', 'agents/manage': '.team-ledger',
    capabilities: '.cap-runtime', 'capabilities/tools': '.cap-list', 'capabilities/skills': '.cap-list',
    'capabilities/mcp': '.cap-list', 'capabilities/extensions': '.cap-list', 'capabilities/storage': '.storage form',
    'capabilities/events': '.auto-history', 'capabilities/workflows': '.auto-history',
  }
  const prefix = process.env.TOUR_PREFIX || '/studio/'
  const entry = app.url + prefix
  for (const [width,height] of [[1440,900],[390,844],[320,568],[820,1024]]) {
    for (const colorScheme of ['light','dark']) {
      const page = await browser.newPage({ viewport: { width,height }, colorScheme, hasTouch: width < 1000, isMobile: width < 1000, reducedMotion: 'reduce' })
      const dir = `${output}/${width}-${colorScheme}`
      await mkdir(dir, { recursive: true })
      page.setDefaultTimeout(4000)
      page.on('pageerror', e => errors.push(`${page.url()} ${e.message}`))
      page.on('response', r => { if (r.status() >= 400) errors.push(`${r.url()} ${r.status()}`) })
      await page.route(entry + '**', route => route.continue({ url: app.url + '/' + route.request().url().slice(entry.length) }))
      await page.route(entry + 'api/storage', route => route.fulfill({ json: {
        steward: '周序', busy: false, policy: { backupDays: null, failedDays: null }, report: null,
      } }))
      async function snap(name) {
        await page.evaluate(() => document.fonts.ready)
        await page.screenshot({ path: `${dir}/${name}.jpg`, quality: 85, animations: 'disabled' })
        const layout = await page.evaluate(() => ({
          overflow: document.documentElement.scrollWidth - innerWidth,
          clipped: [...document.querySelectorAll('button,a,summary,h1,h2,label')].filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).overflowX !== 'auto').map(el => el.textContent.slice(0,40)),
          theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
        }))
        results.push({ width, colorScheme, name, ...layout })
        if (layout.overflow || layout.clipped.length) console.log(results.at(-1))
      }
      for (const [hash,selector] of Object.entries(routes)) {
        await page.goto(entry + '#' + hash)
        await page.locator(selector).filter({ visible: true }).first().waitFor()
        if (hash === 'agents' || hash === `agents/${QA.id}`) await page.evaluate(async () => {
          const urls = new Set([...document.querySelectorAll('.guild *')].map(el =>
            getComputedStyle(el).backgroundImage.match(/url\("([^"]+\.webp)"\)/)?.[1]).filter(Boolean))
          await Promise.all([...urls].map(src => { const img = new Image(); img.src = src; return img.decode() }))
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        })
        await snap(hash.replace('/','-'))
        if (hash === 'agents/manage') {
          await page.getByRole('button',{name:'能力与预设'}).first().click()
          await page.getByRole('button',{name:/^新建(预设)?$/}).waitFor()
          await snap('profile')
          await page.keyboard.press('Escape')
        }
        if (hash === 'capabilities/mcp') {
          await page.getByRole('button',{name:'添加 MCP 服务'}).click()
          await page.getByLabel('服务名称').waitFor()
          await snap('mcp-editor')
          await page.keyboard.press('Escape')
        }
      }
      await page.close()
    }
  }
  await writeFile(`${output}/tour.json`, JSON.stringify({results,errors},null,2))
  assert.deepEqual(errors, [])
  assert.deepEqual(results.filter(row => row.overflow > 0), [])
} finally {
  await browser.close()
  await app.close()
}
