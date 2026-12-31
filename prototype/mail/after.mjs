import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { resolve, join } from 'node:path'
import { execFileSync } from 'node:child_process'

const root = path => pathToFileURL(resolve(path)).href
const sha = execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8'}).trim()
const label = process.argv[2] || sha.slice(0, 10)
assert.match(label, /^[a-zA-Z0-9_-]+$/)
const out = fileURLToPath(new URL(`./${label}/`, import.meta.url))
mkdirSync(out, {recursive:true})
const secret = '私人背景：我周五要陪家人看诊，请别转述。'
const excerpt = '首次启动要预置模型，中断恢复要保存检查点。'
const goal = '比较离线方案'
const question = '请' + goal
const reply = `${secret}\n${excerpt}\n下一步：比较离线方案，列出启动条件与恢复差异。`
const follow = '怎样验证检查点？'
const hook = registerHooks({load(url, context, next) {
  const module = next(url, context)
  if (url !== root('test/provider.ts')) return module
  const source = module.source.toString()
  assert.ok(source.includes("'请核对交办卡。'"))
  return {...module, source:source.replace("'请核对交办卡。'", JSON.stringify(reply))
    .replace('if (plainMail) return stop(`模拟邮件回复：', `if (plainMail && prompt.endsWith('${follow}')) return stop('断网重启后核对上次保存的进度。')\n  if (plainMail) return stop(\`模拟邮件回复：`)}
}})
const {launch,prepare} = await import(root('test/fixture.ts'))
hook.deregister()
const {chromium} = await import(root('node_modules/playwright-core/index.mjs'))
const browser = await chromium.launch({executablePath:process.env.CHROME,timeout:12000})
try {
  for (const [width,height] of (process.argv[3] ? [[1360,900],[390,844],[320,680]] : [[1440,900],[390,844]])) {
    const app = await launch()
    const mobile = width < 500
    const report = {sha,width,height,chrome:browser.version(),reply,steps:[],errors:[]}
    const save = () => writeFileSync(join(out,`${width}.json`), JSON.stringify(report,null,2))
    let page
    try {
      const {agentId} = await prepare(app)
      const task = await app.request('/tasks',{goal:'核对断网启动条件'})
      page = await browser.newPage({viewport:{width,height},hasTouch:mobile,isMobile:mobile,locale:'zh-CN',colorScheme:process.argv[3]?'dark':'light'})
      page.setDefaultTimeout(12000)
      const prefix = process.env.SWITCHBOARD_TEST_PREFIX || '/'
      assert.match(prefix, /^\/(?:[a-zA-Z0-9_-]+\/)*$/)
      const entry = app.url + prefix
      if (prefix !== '/') {
        await page.route(entry + '**', route => route.continue({ url: app.url + '/' + route.request().url().slice(entry.length) }))
        page.on('request', req => { if (req.url().startsWith(app.url) && !req.url().startsWith(entry)) report.errors.push('outside prefix') })
      }
      page.on('pageerror', e => report.errors.push(e.message))
      const panel = page.locator('.mail-panel')
      const editor = panel.getByLabel('对话内容')
      const card = panel.locator('.handoff-card')
      const dialog = page.getByRole('dialog')
      const btn = (name,scope=page) => scope.getByRole('button',{name,exact:true})
      const click = el => mobile ? el.tap() : el.click()
      const tasks = () => app.request('/tasks')
      const mails = () => app.request('/mail')
      async function shot(name) {
        await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))))
        await page.screenshot({path:join(out,`${width}-${name}.png`),animations:'disabled'})
        const overflow = await page.evaluate(()=>[document.documentElement,...document.querySelectorAll('.companion,.mail-panel,.mail-detail,.handoff-card,dialog[open]')].filter(x=>x.clientWidth>0 && x.scrollWidth>x.clientWidth+1).map(el=>[el.className,el.clientWidth,el.scrollWidth]))
        assert.deepEqual(overflow,[],JSON.stringify(overflow))
        assert.deepEqual(report.errors, [])
        if (name === 'receipt') {
          const box = await panel.locator('.mail-receipt button').boundingBox()
          assert.ok(box && box.y >= 0 && box.y + box.height <= height)
          assert.ok(await panel.locator('.mail-receipt button').evaluate(button => {
            const rect = button.getBoundingClientRect()
            return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
          }))
        }
        const list = await tasks()
        assert.ok(!JSON.stringify(list).includes('陪家人看诊'))
        const step = {name,hash:new URL(page.url()).hash,mailVisible:await editor.isVisible(),
          tasks:list.map(t=>({id:t.id,goal:t.goal,projectId:t.projectId,owner:t.owner,ownerAgentId:t.ownerAgentId,board:t.board.map(b=>b.text),runs:t.runs.map(r=>[r.id,r.status])})),
          mail:(await mails()).map(m=>({id:m.id,replyTo:m.replyTo,taskId:m.taskId,proposal:m.handoff?.status,work:m.handoff?.taskId}))}
        report.steps.push(step); save(); console.log(width,name,step.hash,step.mailVisible)
      }
      async function send(text) {
        await editor.fill(text)
        await click(btn('发送',panel))
      }
      async function proposal() {
        await send(question)
        await card.waitFor()
        const [m] = await mails()
        assert.equal(m.answer,reply)
        assert.equal(m.handoff.status,'pending')
        return m.id
      }
      await page.goto(`${entry}#mail/new/${agentId}`)
      await send('周会材料整理')
      await panel.locator('.mail-answer').waitFor()
      await click(btn('另起话题'))
      const original = await proposal()
      await shot('proposal')
      await editor.fill(follow)
      if(mobile) await click(btn('返回同事与话题'))
      const topic = text => panel.locator('.mail-topic').filter({hasText:text})
      await topic(question).waitFor()
      await shot('topics')
      await click(topic('周会材料整理'))
      assert.equal(await editor.inputValue(),'')
      await editor.fill('周会草稿')
      if(mobile) await click(btn('返回同事与话题'))
      await click(topic(question))
      await card.waitFor()
      assert.equal(await editor.inputValue(),follow)
      await shot('draft')
      const share = panel.getByRole('button',{name:/带到工作|摘录/}).first()
      for (const cancel of [true,false]) {
        await click(share)
        const target = dialog.getByLabel('目标工作')
        await target.selectOption(String(task.id))
        const originalText = dialog.getByLabel('回信原文')
        assert.equal(await originalText.inputValue(),reply)
        await click(dialog.getByRole('button',{name:/第 2 段/}))
        await page.waitForFunction(word=>document.querySelector('[aria-label="要公开的内容"]')?.value===word,excerpt)
        await shot(cancel?'excerpt-cancel':'excerpt')
        await click(btn(cancel?'取消':'写入黑板',dialog))
        await dialog.waitFor({state:'hidden'})
        if(cancel) assert.deepEqual((await tasks())[0].board,[])
      }
      const link = panel.getByText(/查看工作黑板/).first()
      await link.waitFor();await shot('receipt');await click(link)
      await page.locator('.blackboard').getByText(excerpt,{exact:true}).waitFor()
      assert.deepEqual((await tasks())[0].board.map(b=>b.text),[excerpt])
      await shot('board')
      await click(btn('回到原话题'))
      await page.waitForURL(`**/#mail/${original}`)
      await card.waitFor()
      assert.equal(await editor.inputValue(),follow)
      await shot('return')
      await click(btn('发送',panel))
      await panel.locator('.mail-answer').nth(1).waitFor()
      const [next] = await mails()
      assert.equal(next.replyTo,original)
      assert.equal(next.taskId,null)
      assert.equal((await tasks()).length,1)
      assert.deepEqual((await tasks())[0].board.map(b=>b.text),[excerpt])
      await shot('follow')
      for (const start of [false,true]) {
        const id = await proposal()
        const before = await tasks()
        await card.scrollIntoViewIfNeeded(); await shot(start?'start-card':'record-card')
        await click(btn(start?'交给北辰推进':'仅建档',card))
        const receipt = panel.locator('.handoff-result').filter({hasText:start?'待答复':'仅建档'}).last()
        await receipt.waitFor()
        const all = await tasks()
        assert.equal(all.length,before.length+1)
        const work = all.find(t=>!before.some(b=>b.id===t.id))
        assert.equal(work.id,(await mails()).find(m=>m.id===id).handoff.taskId)
        assert.equal(work.goal,goal)
        assert.equal(work.projectId,null)
        assert.equal(work.runs.length,start?1:0)
        if(start) assert.equal(work.ownerAgentId,agentId)
        await shot(start?'started':'recorded')
        if(start){
          await click(receipt)
          await page.waitForURL(`**/#desk/${work.id}`)
          await page.getByRole('heading',{name:goal,exact:true}).first().waitFor()
          await shot('work')
          await click(btn('回到原话题')); await page.waitForURL(`**/#mail/${id}`); await card.waitFor({state:'hidden'});await receipt.waitFor()
        }
      }
      assert.deepEqual(report.errors,[])
    } catch(e) {
      console.error(width,e.message,await page?.locator('body').innerText().then(s=>s.slice(-1000)))
      await page?.screenshot({path:join(out,`${width}-error.png`)}).catch(()=>{})
      process.exitCode=1
    } finally {
      save()
      try {await page?.close()} finally {
        await app.close()
        for (const path of [app.dir, app.dir + '-samples']) rmSync(path,{recursive:true,force:true})
      }
    }
  }
} finally {await browser.close()}
