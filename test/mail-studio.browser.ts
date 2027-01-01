import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { chromium, type Locator } from 'playwright-core'
import type { Mail } from '../src/mail.ts'
import type { Task } from '../src/model.ts'
import { assignOwner, seed } from './artifact-fixture.ts'
import { calls, launch, prepare } from './fixture.ts'

async function setup(t: TestContext, width: number) {
  const app = await launch()
  t.after(app.close)
  const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const phone = width <= 390
  const page = await browser.newPage({ viewport: { width, height: width === 320 ? 568 : phone ? 844 : 900 }, isMobile: phone, hasTouch: phone })
  page.setDefaultTimeout(10000)
  const press = (control: Locator) => phone ? control.tap() : control.click()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const editor = page.getByLabel('对话内容', { exact: true })
  async function send(text: string) {
    await editor.fill(text)
    await press(button('发送'))
    const question = page.locator('.mail-question').filter({ hasText: text })
    await page.locator('.mail-turn').filter({ has: question }).locator('.mail-answer').waitFor()
    const [letter]: Mail[] = await app.request('/mail')
    assert.equal(letter.question, text)
    assert.equal(letter.taskId, null)
    assert.equal(letter.runId, null)
    return letter
  }
  const tasks = (): Promise<Task[]> => app.request('/tasks')
  return { app, page, phone, press, button, editor, send, tasks }
}

test('手机私聊滚到末尾后，空输入框有焦点时也能一次点开工作卡', async t => {
  const { app, page, editor, send } = await setup(t, 390)
  const { agentId, projectId } = await prepare(app)
  await app.request('/tasks', { goal: '核对版本', projectId })
  await page.goto(`${app.url}/#mail/new/${agentId}`)
  await send('#1 已经上线了吗')
  await send('现在呢？')

  await editor.tap()
  assert.equal(await editor.inputValue(), '')
  assert.ok(await editor.evaluate(el => el === document.activeElement))
  const thread = page.locator('.mail-detail')
  await thread.evaluate(el => { el.scrollTop = el.scrollHeight })
  await page.getByRole('button', { name: '回到最新消息' }).waitFor({ state: 'hidden' })
  assert.ok(await thread.evaluate(el => el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1))
  await page.locator('a.mail-work').tap()
  await page.waitForURL('**/#desk/1')
  await page.getByLabel('黑板内容').waitFor()
})

async function selectText(paragraph: Locator, text: string) {
  await paragraph.scrollIntoViewIfNeeded()
  const selected = await paragraph.evaluate((el, text) => {
    const node = el.firstChild!
    const start = node.textContent!.indexOf(text)
    const selection = window.getSelection()!
    selection.setBaseAndExtent(node, start, node, start + text.length)
    return selection.toString()
  }, text)
  assert.equal(selected, text)
}

test('手机追问跟随新回信，翻回旧信选字后重排不跳走', async t => {
  const { app, page, editor, send, button } = await setup(t, 390)
  const { agentId } = await prepare(app)
  await page.goto(`${app.url}/#mail/new/${agentId}`)
  const first = await send('库存周会安排')
  await send('逐批核对事务起止时间。'.repeat(60))
  const thread = page.locator('.mail-detail')
  const latest = button('回到最新消息')
  await editor.fill('继续核对\n'.repeat(4))
  await page.waitForFunction(() => {
    const pane = document.querySelector('.mail-detail')!
    return pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 1
  })
  assert.ok(await editor.evaluate(el => el === document.activeElement))
  assert.equal(await latest.isVisible(), false)

  await thread.press('Home')
  await latest.waitFor()
  await selectText(page.locator(`.mail-answer[data-mail-id="${first.id}"] p`), first.question)
  await button('摘录选中句到工作').waitFor()
  const top = await thread.evaluate(el => el.scrollTop)
  await page.setViewportSize({ width: 390, height: 720 })
  assert.equal(await thread.evaluate(el => el.scrollTop), top)
  assert.equal(await page.evaluate(() => getSelection()?.toString()), first.question)
})

test('空草稿跟随所读版本；移除工作后重开不再附带，换工作后刷新来源，普通咨询不执行交办', async t => {
  const { app, page, button, editor, send } = await setup(t, 1440)
  await seed(app)
  const anchor = page.locator('.mail-composer .ctx-anchor')
  async function contact(path: string) {
    await page.goto(`${app.url}/#desk/${path}`)
    await page.locator('.runhead .contact').click()
    assert.equal(await editor.inputValue(), '')
  }
  await contact('1/report')
  assert.match(await anchor.innerText(), /历史旧版/)
  await button('收起对话').click()
  await contact('1/team')
  assert.match(await anchor.innerText(), /team/)
  await button('移除上下文').click()
  await button('收起对话').click()
  await contact('1/report')
  assert.equal(await anchor.count(), 0)
  await button('＋ #1').click()
  assert.match(await anchor.innerText(), /report/)
  await button('移除上下文').click()
  await button('收起对话').click()
  await contact('2/foreign')
  assert.match(await anchor.innerText(), /工作 #2/)
  await page.locator('input[type=file]').first().setInputFiles({ name: '情况.txt', mimeType: 'text/plain', buffer: Buffer.from('背景说明') })
  const letter = await send('仅建档')
  assert.deepEqual(letter.context, { taskId: 2, runId: 'foreign' })
  assert.equal(letter.attachments?.length, 1)
  assert.equal((await app.request('/tasks')).length, 2)
})

for (const width of [1440, 390, 320]) {
  test(`从旧交付选字私聊其他成员，可移除选区和工作，也可从原信返回旧版 · ${width}px`, async t => {
    const { app, page, press, button, editor, send, tasks } = await setup(t, width)
    await seed(app)
    const owner = await assignOwner(app)
    const quotedHandoffRequest = '请比较离线方案'
    const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
    try {
      db.prepare("UPDATE runs SET output=? WHERE id='report'").run(`会议原话：${quotedHandoffRequest}。未选中的成本明细。`)
    } finally { db.close() }
    const before = await tasks()
    const old = `${app.url}/#desk/1/report`
    const paragraph = page.locator('.delivery').getByText(/会议原话/)
    const composer = page.locator('.mail-composer')
    async function bringSelection() {
      await selectText(paragraph, quotedHandoffRequest)
      await button('追问交付人').waitFor()
      await press(button('带入私聊'))
      await press(page.locator('.mail-panel').getByRole('button', { name: `找${owner.name}聊聊`, exact: true }))
      await button('移除选区').waitFor()
      assert.equal(await editor.inputValue(), '')
      const preview = await composer.innerText()
      assert.match(preview, /选择导出格式/)
      assert.match(preview, /历史旧版/)
      assert.ok(preview.includes(quotedHandoffRequest))
      const quoteBox = await composer.locator('.ctx-quote').boundingBox()
      const anchorBox = await composer.locator('.ctx-anchor').boundingBox()
      assert.ok(quoteBox && anchorBox && quoteBox.y + quoteBox.height <= anchorBox.y + anchorBox.height + 1)
    }
    await page.goto(old)
    await selectText(paragraph, quotedHandoffRequest)
    await button('带入私聊').waitFor()
    await page.evaluate(() => window.getSelection()?.removeAllRanges())
    await button('带入私聊').waitFor({ state: 'hidden' })
    await bringSelection()
    await press(button('移除选区'))
    assert.doesNotMatch(await composer.innerText(), /请比较离线方案/)
    assert.match(await composer.innerText(), /历史旧版/)
    await press(button('移除上下文'))
    const free = await send('周会几点开始？')
    assert.ok(!free.context)
    assert.doesNotMatch(calls(app.dir).at(-1)!.input, /选择导出格式|请比较离线方案|成本明细/)

    await page.reload()
    await bringSelection()
    const letter = await send('这句话在说什么？')
    assert.equal(letter.agentId, owner.id)
    assert.ok(letter.context?.selection)
    assert.equal(letter.context.taskId, 1)
    assert.equal(letter.context.runId, 'report')
    const { section, sourceLabel, excerpt } = letter.context.selection
    assert.equal(section, 'delivery')
    assert.match(sourceLabel, /交付正文/)
    assert.equal(excerpt, quotedHandoffRequest)
    assert.ok(!letter.handoff)
    const { input, messages } = calls(app.dir).at(-1)!
    assert.match(input, /工作 #1 · 选择导出格式/)
    assert.match(input, /所读交付.*report/)
    assert.ok(input.includes(quotedHandoffRequest) && input.includes(sourceLabel))
    assert.doesNotMatch(JSON.stringify(messages), /成本明细|修复导出|周会几点开始/)
    assert.deepEqual(await tasks(), before)

    await page.goto(`${app.url}/#mail/${letter.id}`)
    await page.reload()
    await press(page.locator('.mail-turn a[href="#desk/1/report"]').filter({ hasText: quotedHandoffRequest }))
    await page.waitForURL(old)
    await paragraph.waitFor()
    assert.equal(await page.getByLabel('切换执行记录').inputValue(), 'report')
    await press(button('回到原话题'))
    await page.waitForURL(`**/#mail/${letter.id}`)
    await page.locator('.mail-question').filter({ hasText: letter.question }).waitFor()
  })

  test(`切换话题保留搜索、草稿与阅读位置，只把所选回信段落写入黑板，再回原话题 · ${width}px`, async t => {
    const { app, page, phone, press, button, editor, send, tasks } = await setup(t, width)
    const { agentId } = await prepare(app)
    await app.request('/tasks', { goal: '核对库存同步延迟' })
    const before = await tasks()
    const [work] = before
    const conclusion = '批处理持锁 4.2 秒，建议每 50 条提交一次。'
    const text = ['库存复盘：季度审计锁账预演，请勿转述。', '逐批核对事务起止时间。'.repeat(120),
      conclusion, '下一步：安排压测验证重试次数。'].join('\n\n')
    await page.goto(`${app.url}/#mail/new/${agentId}`)
    const other = await send('库存周会安排')
    await press(button('另起话题'))
    const original = await send(text)
    if (phone) await press(button('返回同事与话题'))
    const search = page.getByLabel('搜索对话')
    await search.fill('库存')
    const topic = page.locator('.mail-topic').filter({ hasText: '库存复盘' })
    await press(topic)
    const draft = '怎样验证重试次数？'
    await editor.fill(draft)
    const reading = page.locator('.mail-detail')
    const position = await reading.evaluate(async el => {
      el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) / 2)
      await new Promise(requestAnimationFrame)
      return el.scrollTop
    })
    assert.ok(position > 0)
    const picker = page.getByLabel('切换最近话题')
    await picker.selectOption(String(other.id))
    assert.equal(await editor.inputValue(), '')
    await editor.fill('周会议程草稿')
    if (phone) await press(button('返回同事与话题'))
    assert.equal(await search.inputValue(), '库存')
    await press(topic)
    assert.equal(await editor.inputValue(), draft)
    assert.equal(await reading.evaluate(el => el.scrollTop), position)
    const dialog = page.getByRole('dialog', { name: '带到工作' })
    const paragraph = page.locator('.mail-answer').getByText(conclusion, { exact: true })
    for (const action of ['取消', '写入黑板']) {
      if (action === '取消') {
        await press(button('带到工作'))
        await press(dialog.getByRole('group', { name: '点选段落' }).getByText(conclusion))
      } else {
        await selectText(paragraph, conclusion)
        await press(button('摘录选中句到工作'))
      }
      await dialog.getByLabel('目标工作').selectOption(String(work.id))
      assert.equal(await dialog.getByLabel('目标工作').inputValue(), String(work.id))
      assert.equal(await dialog.getByLabel('要公开的内容').inputValue(), conclusion)
      await press(dialog.getByRole('button', { name: action, exact: true }))
      await dialog.waitFor({ state: 'hidden' })
      if (action === '取消') assert.deepEqual(await tasks(), before)
    }
    await press(page.getByRole('button', { name: /查看工作黑板/ }))
    await page.waitForURL(`**/#desk/${work.id}`)
    await page.locator('.blackboard').getByText(conclusion, { exact: true }).waitFor()
    const published = await tasks()
    assert.equal(published.length, 1)
    assert.deepEqual(published[0].board.map(post => post.text), [conclusion])
    assert.equal(published[0].runs.length, 0)
    assert.doesNotMatch(JSON.stringify(published), /锁账预演|安排压测/)
    assert.equal(calls(app.dir).length, 2)
    await press(button('回到原话题'))
    await page.waitForURL(`**/#mail/${original.id}`)
    assert.equal(await editor.inputValue(), draft)
    await press(page.locator('.mail-heading h3 a'))
    await page.waitForURL(`**/#agents/${agentId}`)
    await press(button('回到原话题'))
    await page.waitForURL(`**/#mail/${original.id}`)
    assert.equal(await editor.inputValue(), draft)
    const reply = await send(draft)
    assert.equal(reply.replyTo, original.id)
    const input = JSON.stringify(calls(app.dir).at(-1)!.messages)
    assert.ok(input.includes(conclusion))
    assert.doesNotMatch(input, /库存周会安排|周会议程草稿/)
    assert.deepEqual(await tasks(), published)
  })
}
