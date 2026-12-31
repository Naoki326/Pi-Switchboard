import { baseline } from '../../../../test/artifact-baseline.ts'
import { chromium } from 'playwright-core'
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'

test('B5', async t => {
  const app = await baseline(); t.after(app.close)
  assert.ok(app.real)
  const browser = await chromium.launch({executablePath:process.env.CHROME}); t.after(()=>browser.close())
  console.log(browser.version())
  const [,old,latest] = app.rows
  const targets = [latest,old].map(r=>({id:r.id,text:JSON.parse(r.output).play[11]}))
  for(const width of [390,1440,320]) await t.test(String(width),async t=>{
    const page=await browser.newPage({viewport:{width,height:width===1440?960:844},hasTouch:width<500});t.after(()=>page.close())
    page.setDefaultTimeout(5000)
    const errors:string[]=[]
    page.on('pageerror',e=>errors.push(e.message))
    await page.goto(app.url+'/#desk/8/'+latest.id)
    await page.locator('.art-site').getByText('打开阅览器').click()
    await page.getByLabel('对照版本').selectOption(old.id)
    for(const target of targets){
      const pane=page.locator('.art-page[data-run="'+target.id+'"]')
      const input=pane.getByLabel('搜索正文');await input.fill(target.text);await input.press('Enter')
      await pane.locator('[data-located]').filter({hasText:target.text}).first().waitFor()
    }
    if(width<500)await page.getByText('主窗 · 正文',{exact:true}).click()
    const session=await page.context().newCDPSession(page)
    for(let round=0;round<5;round++)for(const cache of ['disabled','enabled']){
      await session.send('Network.setCacheDisabled',{cacheDisabled:cache==='disabled'})
      const ms=await page.evaluate(async({targets,width})=>{
        const frame=()=>new Promise(requestAnimationFrame)
        function hit(el:Element){const r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))}
        const times=[]
        for(let i=0;i<20;i++){
          const next=1-i%2, target=targets[next]
          const button=width<500?document.querySelectorAll<HTMLButtonElement>('.pane-tabs button')[next]:document.querySelector<HTMLButtonElement>('[aria-label="互换主副窗"]')!
          if(!hit(button))throw Error('control')
          const start=performance.now();button.click();await frame();await frame()
          const pane=document.querySelector<HTMLElement>(`.art-page[data-run="${target.id}"]`)!
          const block=pane.querySelector('[data-located]')!
          if(width>500&&pane.getAttribute('aria-label')!=='正在阅读')throw Error('role')
          if(!block?.textContent?.includes(target.text)||pane.scrollTop<=0||!hit(block))throw Error('target hit '+[pane.scrollTop,block?.getBoundingClientRect().y,block?.clientHeight])
          times.push(+(performance.now()-start).toFixed(2))
        }
        return times
      },{targets,width})
      appendFileSync('.scratch/b5.jsonl',JSON.stringify({width,round,cache,ms})+'\n')
    }
    assert.deepEqual(errors,[])
  })
})
