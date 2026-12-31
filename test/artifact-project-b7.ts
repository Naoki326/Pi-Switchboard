import assert from 'node:assert/strict'
import test from 'node:test'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { loadavg } from 'node:os'
import { chromium, type Locator } from 'playwright-core'
import { rehearsal } from './artifact-projects.ts'
import { sha } from './artifact-baseline.ts'

const smoke = process.argv.includes('--smoke')
const out = '.scratch/B7-' + Date.now() + '.jsonl'
mkdirSync('.scratch', { recursive:true })
const record = (row: object) => appendFileSync(out, JSON.stringify(row) + '\n')

test('专业视图选择至真实目标可见，含解码和版内更新', { timeout: 660000 }, async t => {
  const n = process.env.DIRECTOR_PROJECT, s = process.env.SOFTWARE_PROJECT
  assert.ok(n && s)
  const { project, app } = await rehearsal(t)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const hash = () => sha(readFileSync('dist/app.js'))
  const host = hash()
  console.log(out)
  record({host, browser:browser.version(), load:loadavg(), smoke})
  for (const [kind,base,path,file] of [['cut',n,app.project,'n1-new'],['review',s,app.second,'s']] as const) {
    const p = await project(base,path)
    p.install(base)
    const doc = await p.deliver('.scratch/' + file + '.json')
    const [plugin] = await doc.views()
    const cut = kind === 'cut'
    for (const width of [1440,390]) {
      const page = await browser.newPage({viewport:{width,height:width===390?844:960},hasTouch:width===390})
      page.setDefaultTimeout(5000)
      const errors:string[] = []
      page.on('pageerror',e=>errors.push(e.name))
      const cdp = await page.context().newCDPSession(page)
      await page.goto(doc.url)
      await page.locator('.art-site').getByText('打开阅览器').click()
      const view = page.locator('.view-surface')
      const button = (name:string) => view.getByRole('button',{name,exact:true})
      const press = async (el:Locator, expected:string, code=false) => {
        await el.evaluate((target,{expected,code}) => {
          target.scrollIntoView({block:'start'})
          target.addEventListener('click', event => {
            if (!event.isTrusted) throw Error('不是浏览器输入')
            const root = target.closest('.view-surface')!
            const start = performance.now()
            const answer = new Promise(resolve => {
              let first = 0
              function frame() {
                const elapsed = performance.now()-start
                if (elapsed > 4000) return resolve(null)
                const element = code ? root.querySelector('.vs-code [aria-current] button')
                  : [...root.querySelectorAll('img')].find(img => img.alt.includes(expected))
                if (!element || (element instanceof HTMLImageElement && (!element.complete || !element.naturalWidth))) {
                  first = 0
                  return requestAnimationFrame(frame)
                }
                const box = element.getBoundingClientRect()
                const pane = root.closest('.art-page')!.getBoundingClientRect()
                const left = Math.max(box.left,pane.left), right = Math.min(box.right,pane.right)
                const top = Math.max(box.top,pane.top), bottom = Math.min(box.bottom,pane.bottom)
                if (bottom<=top || right<=left || !element.contains(document.elementFromPoint((left+right)/2,(top+bottom)/2))) {
                  element.scrollIntoView({block:'center'})
                  first = 0
                  return requestAnimationFrame(frame)
                }
                if (first) return resolve({first,stable:performance.now()-start})
                first = performance.now()-start
                requestAnimationFrame(frame)
              }
              requestAnimationFrame(frame)
            })
            Reflect.set(window,'measured',answer)
          }, {once:true,capture:true})
        }, {expected,code})
        if (width === 390) await el.tap()
        else await el.click()
        const result = await page.evaluate(() => {
          const sample = Reflect.get(window,'measured')
          Reflect.deleteProperty(window,'measured')
          return sample
        })
        assert.ok(result, '未命中 ' + expected)
        return result
      }
      await page.locator('.reader-views').getByText(plugin.name,{exact:true}).click()
      await view.waitFor()
      const actions = cut ? [['第 2 格','第 2 格'],['第 1 格','第 1 格']] : [['行走途中','行走途中 · 桌面'],['休息','休息 · 桌面']]
      for (const [name,alt] of actions) await press(button(name),alt)
      for (let round=0;round<(smoke?1:5);round++) for(const cold of round%2?[false,true]:[true,false]) {
        await cdp.send('Network.setCacheDisabled',{cacheDisabled:cold})
        for(let i=0;i<(smoke?2:20);i++) {
          const [name,alt] = actions[i%2]
          const frame = await press(button(name),alt)
          record({kind,width,round,cold,i,...frame,load:loadavg()[0],digest:doc.digest})
          if(!cut) {
            const source = await press(button('源码'),'source',true)
            record({kind:'source',width,round,cold,i,...source,load:loadavg()[0]})
          }
        }
        console.log(kind,width,round,cold)
      }
      assert.deepEqual(errors,[])
      await page.close()
      assert.equal(hash(),host)
    }
  }
})
