import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { writeFile } from 'node:fs/promises'

const browser = await chromium.launch({ executablePath: process.env.CHROME })
const samples = []
const roots = process.argv.slice(2,4).map(p => resolve(p))
assert.equal(roots.length, 2)
try {
  const apps = []
  try {
    for (const root of roots) {
      const {launch, prepare} = await import(`${root}/test/fixture.ts`)
      const app = await launch()
      apps.push(app)
      await prepare(app)
      for (const name of ['青禾','陆川','林深']) await app.request('/agents',{name,role:'核对记录',provider:'lab',model:'scout'})
    }
    for (let round = 1; round <= 5; round++) for (const [index,app] of apps.entries()) {
      const page = await browser.newPage({viewport:{width:1360,height:860}})
      page.setDefaultTimeout(8000)
      const client = await page.context().newCDPSession(page)
      await client.send('Performance.enable')
      const errors = []
      page.on('pageerror',e => errors.push(e.message))
      page.on('response',r => { if (!r.ok()) errors.push(r.status()) })
      await page.goto(app.url + '/#capabilities')
      await page.getByLabel('新成员默认模型').locator('option').filter({hasText:'lab / scout'}).waitFor({state:'attached'})
      const load = await page.evaluate(() => ({ready:performance.now(), bytes:performance.getEntriesByType('resource').reduce((s,r) => s+r.encodedBodySize,0)}))
      await page.getByRole('link',{name:'团队',exact:true}).click()
      await page.waitForFunction(() => document.querySelectorAll('.guild .actor').length >= 4)
      const frames = await page.evaluate(async () => {
        const times = []
        const animations = document.getAnimations().length
        for(let i=0; i<36; i++) times.push(await new Promise(resolve => requestAnimationFrame(resolve)))
        return {animations, gaps:times.slice(1).map((t,i) => Math.round((t-times[i])*10)/10)}
      })
      assert.ok(frames.animations > 0)
      await page.getByRole('link',{name:'能力',exact:true}).click()
      await page.getByLabel('新成员默认模型').waitFor()
      const {metrics} = await client.send('Performance.getMetrics')
      assert.deepEqual(errors,[])
      samples.push({round,index,...load,...frames,errors,...Object.fromEntries(metrics.filter(m=>['TaskDuration','ScriptDuration','LayoutDuration','JSHeapUsedSize','Nodes'].includes(m.name)).map(m=>[m.name,m.value]))})
      await page.close()
    }
    await writeFile(process.argv[4], JSON.stringify(samples,null,2))
  } finally { for (const app of apps) await app.close() }
} finally { await browser.close() }
