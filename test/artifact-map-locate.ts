import { appendFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { baseline } from './artifact-baseline.ts'

const app = await baseline()
const browser = await chromium.launch({ executablePath: process.env.CHROME })
const output = `.scratch/locate-${Date.now()}.jsonl`
try {
  const [sample] = app.rows
  const lines = sample.output.split('\n')
  const line = app.real ? 84 : lines.indexOf('## 验证结果') + 1
  const name = lines[line - 1].replace(/^## /, '')
  for (const width of [390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 960 }, hasTouch: width === 390 })
    page.setDefaultTimeout(6000)
    await page.goto(`${app.url}/#desk/5/${sample.id}`)
    await page.locator('.art-site').getByRole('button', { name: '打开阅览器' }).click()
    for (let round = 1; round <= 5; round++) {
      const rows = await page.evaluate(async ({ name, line }) => {
        const get = (selector: string) => document.querySelector<HTMLElement>(selector)!
        const frame = () => new Promise(requestAnimationFrame)
        const hit = (el: HTMLElement) => {
          const b = el.getBoundingClientRect()
          return el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2))
        }
        const rows = []
        for (let i = 0; i < 20; i++) {
          const tab = get('.art-views button:nth-child(2)')
          tab.scrollIntoView({ block: 'center' })
          if (!hit(tab)) throw Error('tab')
          const start = performance.now()
          tab.click()
          let node
          do {
            await frame()
            if (performance.now() - start > 4000) throw Error('node')
            node = Array.from(document.querySelectorAll<HTMLButtonElement>('.art-views + .mm-inline .mm-label')).find(b => b.textContent === name)
          } while (!node || !hit(node) || get('.art-views + .mm-inline .mm-plane').style.transform.startsWith('translate(0px, 0px)'))
          const ready = performance.now()
          node.click()
          let go
          do {
            await frame()
            if (performance.now() - ready > 2000) throw Error('no action')
            go = Array.from(document.querySelectorAll<HTMLButtonElement>('.mm-info button')).find(b => b.textContent?.includes('前往正文'))
          } while (!go)
          go.scrollIntoView({ block: 'center' })
          if (!hit(go)) throw Error('locate')
          const before = performance.now()
          go.click()
          await frame()
          const heading = get(`[data-located][data-source-line="${line}"]`)
          if (!heading || heading.textContent !== name || !hit(heading)) throw Error('heading')
          rows.push([ready - start, performance.now() - before, get('.art-page').scrollTop])
        }
        return rows
      }, { name, line })
      appendFileSync(output, JSON.stringify({ width, round, rows }) + '\n')
    }
    await page.close()
  }
} finally { await browser.close(); await app.close() }
