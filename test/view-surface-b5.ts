import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync } from 'node:fs'
import { cpus, loadavg } from 'node:os'
import { component } from './view-surface-page.ts'

const script = `
import { createRoot } from 'react-dom/client'
import { Surface } from './web/views/Surface.tsx'
import { MindMapView } from './web/MindMapView.tsx'
const root = createRoot(document.querySelector('main'))
function update(version) {
  const children = Array.from({length: 299}, (_, i) => ({kind: 'button', key: 'cell' + i,
    label: version + '/' + i, selected: i === version % 2}))
  root.render(<Surface tree={{kind:'stack', key:'root', children}} assetIds={[]} assetUrl={() => ''}
    onEvent={(e, native) => {
      if (e.key !== 'cell' + ((version + 1) % 2) || native.type !== 'click') throw Error('wrong cell')
      update(version + 1)
    }}/>)
}
if (location.hash === '#map') root.render(<MindMapView runId="sample" root={{name:'A', depth:1,
  children:[{name:'B', children:[{name:'C',children:[]}]}]}}/>)
else update(0)
`
const dir = '.scratch/AR-17'
mkdirSync(dir, { recursive: true })
const path = `${dir}/b5-${Date.now()}.jsonl`
const record = (data: object) => appendFileSync(path, JSON.stringify(data) + '\n')
const smoke = process.argv.includes('--smoke')
const app = await component(script)
console.log(path)
record({ browser: app.browser.version(), node: process.version, cpu: cpus()[0].model, cores: cpus().length, load: loadavg() })
const requested = process.argv.slice(2).filter(arg => /^\d+$/.test(arg)).map(Number)
const widths = requested.length ? requested : [320, 1440, 390, 1360]
try {
  await Promise.all(widths.map(async width => {
    const page = await app.open(width)
    const url = page.url()
    page.on('response', res => { if (res.status() >= 400) app.errors.push(String(res.status())) })
    const session = await page.context().newCDPSession(page)
    for (const cold of [true, false]) {
      await session.send('Network.setCacheDisabled', { cacheDisabled: cold })
      for (let round = 1; round <= (smoke ? 1 : 5); round++) for (const side of ['map', 'surface']) {
        const samples = []
        await page.evaluate(hash => { location.hash = hash }, side)
        for (let i = 0; i < (smoke ? 2 : 20); i++) {
          if (cold || !i) await page.reload()
          assert.equal(page.url(), url + '#' + side)
          const sample = await page.evaluate(async ({ map, version }) => {
            const start = performance.now()
            const frame = async () => {
              if (performance.now() - start > 3000) throw Error('target timeout')
              await new Promise(requestAnimationFrame)
            }
            const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector)
            function hit(el: HTMLButtonElement | null) {
              if (!el || el.disabled) return false
              const b = el.getBoundingClientRect()
              return el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2))
            }
            const index = version % 2
            const from = map ? '.mm-toggle[aria-expanded=false]' : `main button:nth-child(${index + 1})`
            if (map && button('.mm-toggle[aria-expanded=true]')) button('.mm-toggle')!.click()
            while (!hit(button(from))) await frame()
            const clicked = button(from)!
            if (!map && clicked.textContent !== `${version - 1}/${index}`) throw Error('wrong initial cell')
            const t = performance.now()
            clicked.click()
            const dispatch = performance.now() - t
            let ready = 0, first = 0
            while (ready < 2) {
              await frame()
              const target = map ? button('[data-topic="0.1.1"]') : button(from)
              const valid = map ? target?.textContent === 'C' : target?.textContent === `${version}/${index}` &&
                target.ariaPressed === 'true' && document.querySelectorAll('main button').length === 299 &&
                button('main button:last-child')?.textContent === `${version}/298`
              ready = valid && !scrollY && !scrollX && hit(target) ? ready + 1 : 0
              if (ready === 1) first = performance.now() - t
            }
            return { dispatch, first, total: performance.now() - t }
          }, { map: side === 'map', version: cold ? 1 : i + 1 })
          samples.push(sample)
        }
        const p95 = samples.map(s => s.total).sort((a,b) => a-b)[Math.ceil(samples.length * .95)-1]
        record({ width, cold, round, side, samples, p95, errors: app.errors, load: loadavg() })
        console.log(width, cold, round, side, p95.toFixed(1))
        assert.deepEqual(app.errors, [])
      }
    }
    await page.close()
  }))
} finally { await app.close() }
