import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { chromium, type Route } from 'playwright-core'
import { assignOwner, seed } from './artifact-fixture.ts'
import { calls, launch } from './fixture.ts'

const excerpt = '两种导出格式不兼容。'
const inquiry = '**/api/tasks/1/inquiry'

async function setup(t: TestContext) {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const owner = await assignOwner(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  try {
    db.prepare("UPDATE runs SET output=? WHERE id='report'").run(`未选中的前文。${excerpt}未选中的附录。`)
  } finally { db.close() }
  const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(10000)
  const url = `${app.url}/#desk/1/report`
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const form = page.getByRole('dialog', { name: '向方乔追问' })
  const editor = page.getByLabel('对话内容', { exact: true })
  async function select() {
    const paragraph = page.locator('.delivery').getByText(/未选中的前文/)
    await paragraph.scrollIntoViewIfNeeded()
    await paragraph.evaluate((el, text) => {
      const node = el.firstChild!
      const start = node.textContent!.indexOf(text)
      window.getSelection()!.setBaseAndExtent(node, start, node, start + text.length)
    }, excerpt)
    await button('追问交付人').waitFor()
  }
  return { app, page, url, button, form, editor, select, owner }
}

test('当前黑板筛选决定后，从私聊摘录回同一工作，回执清除筛选并定位新讨论帖', { timeout: 45000 }, async t => {
  const { app, page, url, button, editor } = await setup(t)
  await app.request('/tasks/1/board', { kind: 'decision', text: '只核对格式', requestId: 'decision' })
  await page.goto(url)
  const board = page.locator('.blackboard')
  await board.getByRole('button', { name: '决定', exact: true }).click()
  await page.locator('.runhead .contact').click()
  const text = '导出前应先核对字段。'
  await editor.fill(`私下背景不公开。\n\n${text}\n\n后续单独讨论。`)
  await button('发送').click()
  await button('带到工作').click()
  const share = page.getByRole('dialog', { name: '带到工作' })
  assert.equal(await share.getByLabel('目标工作').inputValue(), '1')
  await share.getByRole('group', { name: '点选段落' }).getByText(text).click()
  assert.equal(await share.getByLabel('要公开的内容').inputValue(), text)
  await button('写入黑板').click()
  const receipt = page.locator('.mail-receipt')
  const id = await receipt.getAttribute('data-receipt')
  assert.equal(await board.locator('.categories [aria-pressed=true]').innerText(), '决定')
  await receipt.getByRole('button', { name: /查看工作黑板/ }).click()
  const post = board.locator(`.post[data-kind="讨论"][data-post-id="${id}"]`)
  await post.waitFor()
  assert.equal(await board.locator('.categories [aria-pressed=true]').innerText(), '全部')
  assert.equal(await post.locator('p').innerText(), text)
  assert.ok(await post.evaluate(node => node.getAnimations().length > 0))
  assert.equal(page.url(), url)

  // 同一回执再次打开时，原帖已在折叠区，不能误定位到最新留言。
  for (let i = 1; i <= 6; i++) {
    await app.request('/tasks/1/board', { kind: 'note', text: `后续留言 ${i}`, requestId: `later-${i}` })
  }
  await board.getByText('后续留言 6', { exact: true }).waitFor()
  await board.getByRole('button', { name: '决定', exact: true }).click()
  await receipt.getByRole('button', { name: /查看工作黑板/ }).click()
  await post.waitFor()
  assert.equal(await board.locator('.stream-toggle').getAttribute('aria-expanded'), 'true')
  assert.ok(await post.evaluate(node => node.getAnimations().length > 0))
})

test('旧版选区追问只提交摘引和问题；再带入私聊打开已有追问，不把选区留给下一位成员', { timeout: 45000 }, async t => {
  const { app, page, url, button, form, editor, select, owner } = await setup(t)
  await page.goto(url)
  await page.locator('.runhead .contact').click()
  await editor.fill('私聊标记：内部预算')
  await button('发送').click()
  await page.locator('.mail-answer').waitFor()
  await button('收起对话').click()
  await select()
  await button('追问交付人').click()
  assert.equal(await form.locator('.ctx-quote').innerText(), excerpt)
  const question = '具体指哪些字段？'
  await form.getByLabel('追问内容').fill(question)
  const request = page.waitForRequest(inquiry)
  await form.getByRole('button', { name: '发送追问' }).click()
  const body = (await request).postDataJSON()
  assert.ok(body.requestId)
  assert.deepEqual(body, { runId: 'report', requestId: body.requestId, question: `“${excerpt}”\n\n${question}` })
  await page.locator('.mail-origin').waitFor()
  await page.locator('.mail-answer').waitFor()
  const [letter] = await app.request('/mail')
  assert.equal(letter.runId, 'report')
  assert.equal(letter.agentId, 1)
  assert.equal(letter.replyTo, null)
  assert.equal(letter.question, body.question)
  assert.doesNotMatch(JSON.stringify(calls(app.dir).at(-1)!.messages), /内部预算/)
  await button('收起对话').click()
  await select()
  await button('带入私聊').click()
  await page.locator('.mail-topic').filter({ hasText: '成果追问' }).click()
  await page.locator('.mail-origin').waitFor()
  await button('返回同事与话题').click()
  await page.locator('.mail-panel').getByRole('button', { name: `找${owner.name}聊聊` }).click()
  const anchor = page.locator('.mail-composer .ctx-anchor')
  assert.match(await anchor.innerText(), /历史旧版/)
  assert.equal(await anchor.locator('.ctx-quote').count(), 0)
  assert.equal(await editor.inputValue(), '')
})

test('关闭追问弹窗后，即使原请求成功也不切走另一位成员的草稿', { timeout: 45000 }, async t => {
  const { page, url, button, form, editor, select, owner } = await setup(t)
  const held = Promise.withResolvers<Route>()
  await page.route(inquiry, route => held.resolve(route))
  await page.goto(url)
  await select()
  await button('追问交付人').click()
  await form.getByLabel('追问内容').fill('哪种格式可用？')
  await form.getByRole('button', { name: '发送追问' }).click()
  const route = await held.promise
  await form.getByRole('button', { name: '关闭' }).click()
  await button('对话').click()
  await page.locator('.mail-panel').getByRole('button', { name: `找${owner.name}聊聊` }).click()
  const draft = '下次核对时间'
  await editor.fill(draft)
  const result = page.waitForResponse(inquiry)
  await route.continue()
  const response = await result
  assert.ok(response.ok())
  await response.finished()
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  assert.equal(await editor.inputValue(), draft)
  assert.equal(await page.locator('.mail-heading h3 a').innerText(), owner.name)
})
