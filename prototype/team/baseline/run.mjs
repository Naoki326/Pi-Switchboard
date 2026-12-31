import {createRequire} from 'node:module'
import {resolve,join} from 'node:path'
import {existsSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {api,marker,finding} from './fixture.mjs'

const root=resolve(process.argv[2] || '.')
const tag=process.argv[3] || 'before'
assert.match(tag,/^[a-zA-Z0-9_-]+$/)
const {chromium}=createRequire(join(root,'test/browser.ts'))('playwright-core')
const browser=await chromium.launch({executablePath:process.env.CHROME,timeout:12000})
const prefix='https://fixture.invalid/lab/team/'
const hash=s=>createHash('sha256').update(s).digest('hex')
async function journey(width,height) {
  const dir=join(import.meta.dirname,tag,String(width))
  mkdirSync(dir,{recursive:true})
  const touch=width===390
  const page=await browser.newPage({viewport:{width,height},hasTouch:touch,isMobile:touch,locale:'zh-CN',timezoneId:'Asia/Shanghai',serviceWorkers:'block'})
  page.setDefaultTimeout(3500)
  const steps=[],requests=[],errors=[]
  const log={width,height,touch,browser:browser.version(),bundle:hash(readFileSync(join(root,'dist/app.js'))),fixture:hash(JSON.stringify(api)),prefix,requests,errors,steps}
  const save=()=>writeFileSync(join(dir,'trace.json'),JSON.stringify(log,null,2)+'\n')
  page.on('pageerror',e=>{errors.push(e.message);console.error(e.message)})
  await page.context().route('**/*',route=>{
    const req=route.request(), url=req.url(), path=url.slice(prefix.length).split('?')[0] || 'index.html'
    requests.push(`${req.method()} ${url}`)
    if(req.method()==='GET' && url.startsWith(prefix)) {
      if(path.startsWith('api/') && Object.hasOwn(api,path.slice(4))) return route.fulfill({json:api[path.slice(4)]})
      if(/^[\w.-]+\.(html|js|css|svg|webp|png|woff2)$/.test(path) && existsSync(join(root,'dist',path))) return route.fulfill({path:join(root,'dist',path)})
    }
    console.error('blocked',url);errors.push(`blocked ${req.method()} ${url}`);return route.abort()
  })
  const role=(kind,name)=>page.getByRole(kind,{name}).filter({visible:true}).first()
  const button=name=>role('button',name)
  const link=name=>role('link',name)
  const person=button(/白榆/)
  const chat=button(/单独聊聊|单独咨询/)
  const detail=()=>link(/甲 · 核对灯罩光路/).isVisible()
  async function hit(loc) {
    const text=await loc.evaluate(el=>el.getAttribute('aria-label')||el.innerText)
    if(touch) await loc.tap(); else await loc.click()
    steps.push({action:touch?'tap':'click',text})
  }
  async function snap(name,privateView=false) {
    await page.evaluate(()=>document.fonts.ready)
    await page.screenshot({path:join(dir,name+'.png')})
    const text=await page.locator('body').innerText()
    const state=await page.evaluate(()=>({route:location.hash,scrollWidth:document.documentElement.scrollWidth,focus:document.activeElement.getAttribute('aria-label')||document.activeElement.tagName,controls:[...document.querySelectorAll('button,a,summary')].filter(e=>e.getClientRects().length).map(e=>{const {x,y,width,height}=e.getBoundingClientRect();return [e.getAttribute('aria-label')||e.innerText,x,y,width,height]})}))
    steps.push({name,...state,text,hasA:await detail()});save()
    console.log(width,name,state.route)
    if(name!=='05-chat') assert.equal(text.includes(marker),privateView)
    for(const area of await page.locator('.guild, .team, .workspace').all()) assert.ok(!(await area.innerText()).includes(marker))
  }
  async function reopen(){
    if(!await detail()) await hit(person)
    await link(/甲 · 核对灯罩光路/).waitFor()
  }
  async function back(name){
    await page.goBack();steps.push({action:'browser back'})
    await page.getByText('公会大厅',{exact:true}).first().waitFor()
    await snap(name)
  }
  try {
    await page.goto(prefix+'#agents')
    await person.waitFor()
    await page.evaluate(()=>Promise.all([...document.images].map(i=>i.decode().catch(()=>{}))))
    await snap('01-hall')
    await hit(person)
    await link(/甲 · 核对灯罩光路/).waitFor()
    await snap('02-member')
    for(const t of api.desk.tasks) assert.ok(await link(t.goal).isVisible(),t.goal)
    await hit(link(/甲 · 核对灯罩光路/))
    await page.getByText(finding,{exact:false}).first().waitFor()
    await snap('03-delivery')
    await hit(button(/^打开阅览器$/))
    const reader=page.getByRole('dialog',{name:'成果阅览器'})
    await reader.getByText(finding,{exact:false}).first().waitFor()
    await snap('03b-reader')
    await hit(reader.getByRole('button',{name:/关闭/}).first())
    await reader.waitFor({state:'hidden'})
    await back('04-return')
    await reopen()
    await hit(chat)
    await page.getByText('独立咨询',{exact:true}).filter({visible:true}).first().waitFor()
    await page.getByRole('heading',{name:/白榆/}).filter({visible:true}).first().waitFor()
    await snap('05-chat',true)
    await hit(button(/^收起对话$/))
    await button(/^收起对话$/).waitFor({state:'hidden'})
    await snap('06-close')
    await reopen()
    await hit(link(/成员管理与历史|管理与历史/))
    const past=page.locator('summary').filter({hasText:'过往调查'}).first()
    await hit(past)
    await page.locator('details[open] a').filter({hasText:'甲 ·'}).first().waitFor()
    await snap('07-history')
    await back('08-history-return')
    await page.goto(prefix+'#mail/71')
    await page.getByText(marker,{exact:true}).first().waitFor()
    await snap('09-private-control',true)
    // Fresh documents keep secondary entry checks independent of back-stack behavior.
    async function hall(){
      await page.goto(prefix+'#agents')
      await page.reload()
      await person.waitFor()
      steps.push({action:'fresh hall'})
    }
    for(const [name,snapshot] of [['星河','10-wait'],['霜月','11-reported']]) {
      await hall()
      await hit(button(new RegExp(name)))
      await link(/丙 · 调查塔身稳定性/).waitFor()
      await snap(snapshot)
    }
    await hall()
    await hit(page.getByText('白榆',{exact:true}).filter({visible:true}).first())
    await link(/甲 · 核对灯罩光路/).waitFor()
    await snap('12-name')
    await hall()
    for(let i=0;i<40;i++) {
      await page.keyboard.press('Tab')
      const focused=await page.evaluate(()=>document.activeElement.getAttribute('aria-label')||document.activeElement.innerText)
      steps.push({action:'Tab',focused})
      if(focused?.includes('白榆') && await page.locator('button:focus,a:focus').count()) break
    }
    await page.keyboard.press('Enter');steps.push({action:'Enter'})
    await link(/甲 · 核对灯罩光路/).waitFor()
    await snap('13-keyboard')
    for(const [i,step] of [[1,'14-participant'],[2,'15-assignment']]) {
      await hall()
      await reopen()
      const task=api.desk.tasks[i]
      await hit(link(task.goal))
      await page.locator('.workspace').getByText(task.goal,{exact:true}).first().waitFor()
      if(i===2) await page.waitForFunction(()=>document.body.innerText.includes('汇总底座和风载调查'))
      await snap(step)
      await back(step+'-return')
    }
    assert.ok(requests.includes(`GET ${prefix}api/runs/report-a/report`))
    assert.deepEqual(errors,[])
    log.complete=true
  } catch(e) {
    console.error(width,e.message,(await page.locator('body').innerText()).slice(0,800));process.exitCode=1
    log.failure=e.message
    await page.screenshot({path:join(dir,'failure.png')})
  } finally {save();await page.close()}
}
try {await Promise.all([journey(1440,900),journey(390,844)])} finally {await browser.close()}
