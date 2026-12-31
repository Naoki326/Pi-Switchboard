import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { rehearsal } from './artifact-projects.ts'
import { sha } from './artifact-baseline.ts'

test('独立项目只用公开资料编写并升级的视图：正式交付、对比、撤除', { timeout: 120000 }, async t => {
  const root = process.env.INDEPENDENT_PROJECT, before = process.env.INDEPENDENT_V1
  assert.ok(root && before, '需要空项目实验两版已归档的源码')
  const { app, project } = await rehearsal(t)
  const p = await project(root, app.project)
  p.install(before)
  const record = await p.deliver('weather.json')
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  mkdirSync('.scratch/independent', { recursive:true })
  const hash = () => sha(readFileSync('dist/app.js'))
  const host = hash()
  for (const version of ['1.0.0','1.1.0']) {
    if (version === '1.1.0') await p.publish(root)
    const [v] = await record.views()
    assert.equal(v.version, version)
    for (const width of [1440,390,320,1360]) {
      const page = await browser.newPage({viewport:{width,height:width < 500 ? 844 : 960}, hasTouch:width < 500})
      page.setDefaultTimeout(6000)
      await page.goto(record.url)
      const click = (name: string) => {
        const button = page.getByRole('button',{name,exact:true})
        return width < 500 ? button.tap() : button.click()
      }
      await click('打开阅览器')
      await click(v.name)
      const ridge = page.locator('.view-surface').getByRole('button',{name:'松岭站',exact:true})
      if (width < 500) await ridge.tap()
      else await ridge.click()
      await page.getByRole('button',{name:'返回松岭站正文'}).waitFor()
      if (version === '1.1.0') {
        await click('两站对比')
        await page.locator('.view-surface').getByText(/比.+高 .+ °C/).waitFor()
      }
      await page.screenshot({path:'.scratch/independent/' + version + '-' + width + '.png'})
      await click('返回松岭站正文')
      await page.locator('.art-actions[data-section="ridge"]').waitFor()
      await page.locator('.reader-views').getByRole('button',{name:'正文',exact:true}).click()
      await page.locator('[data-section="ridge"] [data-block="observation"][data-located]').waitFor()
      await click('关闭阅览器')
      await page.waitForFunction(() => !document.querySelector('iframe'))
      await page.close()
      console.log(version,width,v.digest)
    }
  }
  await p.publish()
  assert.deepEqual(await record.views(), [])
  assert.equal(hash(),host)
})
