import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { chromium, type Locator } from 'playwright-core'
import { assignOwner, codeId, revision, seed } from './artifact-fixture.ts'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import type { Task } from '../src/model.ts'

async function setup(t: TestContext, width: number) {
  const app = await launch()
  t.after(app.close)
  const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const phone = width === 320
  const page = await browser.newPage({ viewport: { width, height: phone ? 568 : 840 }, hasTouch: phone })
  page.setDefaultTimeout(8000)
  const press = (control: Locator) => phone ? control.tap() : control.click()
  const reader = page.getByRole('dialog', { name: '成果阅览器' })
  async function open(path: string) {
    await page.goto(app.url + '/#desk/' + path)
    await press(page.getByRole('button', { name: '打开阅览器' }))
    await reader.waitFor()
  }
  async function ask(author: string, question: string) {
    await press(reader.getByRole('button', { name: /追问这份/ }))
    const form = page.getByRole('dialog', { name: `向${author}追问` })
    await form.getByLabel('追问内容').fill(question)
    await press(form.getByRole('button', { name: '发送追问' }))
    await reader.waitFor({ state: 'hidden' })
    await page.locator('.mail-question').filter({ hasText: question }).waitFor()
    await page.locator('.mail-answer').waitFor()
  }
  // The consultation envelope is the only expected addition to work history.
  const records = async () => (await app.request('/tasks') as Task[]).map(({ consultations, ...task }) => task)
  return { app, page, reader, open, ask, press, records }
}

for (const width of [1360, 320]) test(`项目交付：读甲对照同树乙，丙到达后仍向甲的交付人追问原文 · ${width}px`, async t => {
  const { app, page, reader, open, ask, records } = await setup(t, width)
  await seed(app)
  const owner = await assignOwner(app)
  const { id: projectId } = await app.request('/projects', { path: app.project })
  await app.request('/tasks/1/project', { projectId })
  // Seed two more deliveries in the disposable instance, without executing project code.
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  function submit(id: string, output: string) {
    db.prepare(`INSERT INTO runs(id,requestId,taskId,executor,agentId,startedAt,status,access,revision,output,cwd)
      SELECT ?,?,taskId,?,?,startedAt,status,access,revision,?,cwd FROM runs WHERE id=?`)
      .run(id, id, owner.name, owner.id, output, codeId)
    db.prepare('INSERT INTO revisions SELECT ?,data FROM revisions WHERE runId=?').run(id, codeId)
  }
  db.prepare('UPDATE runs SET output=output || ? WHERE id=?').run('\n\n' + '核对详情。'.repeat(40) + '甲的末段证据', codeId)
  submit('second', '乙的复查结论')
  await open('1')
  const selected = reader.getByLabel('正在阅读的版本')
  await selected.selectOption(codeId)
  const against = reader.getByLabel('对照版本')
  await against.selectOption('second')
  await reader.getByRole('region', { name: '正在阅读' }).getByText(/交付说明：修复导出/).first().waitFor()
  await reader.getByRole('region', { name: '对照' }).getByText(/乙的复查结论/).first().waitFor()
  submit('third', '丙的后续记录')
  await selected.locator('option[value="third"]').waitFor({ state: 'attached' })
  assert.equal(await selected.inputValue(), codeId)
  assert.equal(await against.inputValue(), 'second')
  const before = await records()
  await ask('方乔', '为何重试？')
  assert.deepEqual(await records(), before)
  const [letter] = await app.request('/mail')
  assert.equal(letter.runId, codeId)
  assert.equal(letter.agentId, 1)
  assert.equal(letter.taskId, 1)
  const [{ input }] = calls(app.dir)
  assert.ok(input.includes(revision.tree))
  assert.match(input, /交付说明：修复导出.*首次失败，修正后再次运行.*甲的末段证据/)
  assert.doesNotMatch(input, /乙的复查结论|丙的后续记录/)
  assert.match(await page.locator('.mail-answer').innerText(), /首次失败/)
  await page.locator(`.mail-origin a[href="#desk/1/${codeId}"]`).waitFor()
})

for (const width of [1360, 320]) test(`已验收的独立、子任务及整体报告：只收解释，不重开；普通私聊不带材料 · ${width}px`, async t => {
  const { app, page, open, ask, press, records } = await setup(t, width)
  const { request } = app
  const { agentId } = await prepare(app)
  const parent = await request('/tasks', { goal: '核对启动条件' })
  const child = await request(`/tasks/${parent.id}/children`, { goal: '无缓存断网实验' })
  const single = await request('/tasks', { goal: '有缓存断网实验' })
  const reports = []
  for (const { id } of [child, parent, single]) {
    const root = `/tasks/${id}`
    const run = await request(root + '/runs', { agentId, requestId: 'report' })
    const report = await waitRun(app, run.id, r => r.status === 'succeeded')
    assert.equal(!!report.overall, id === parent.id)
    assert.ok(!report.revision)
    await request(root + '/accept', { runId: report.id })
    reports.push(report)
  }
  const before = await records()
  for (const report of reports) {
    await open(String(report.taskId))
    await ask('北辰', `第${report.taskId}份的依据是什么？`)
    assert.ok((await page.locator('.mail-answer').innerText()).includes(report.output))
    assert.match(await page.locator('.mail-origin').innerText(), /成果追问/)
    await page.locator(`.mail-origin a[href="#desk/${report.taskId}/${report.id}"]`).waitFor()
    await press(page.getByRole('button', { name: '收起对话' }))
    await page.getByRole('button', { name: '重新打开' }).waitFor()
    assert.equal(await page.locator('nav b').count(), 0)
  }
  assert.deepEqual(await records(), before)
  await press(page.getByTitle(/独立对话，不携带工作内容/))
  await page.getByLabel('对话内容').fill('周末好！')
  await press(page.getByRole('button', { name: '发送', exact: true }))
  await page.locator('.mail-answer').filter({ hasText: '周末好！' }).waitFor()
  const plain = calls(app.dir).at(-1)!
  assert.doesNotMatch(JSON.stringify(plain.messages), /日志 [AB]|核对启动条件|所读交付|份的依据/)
})

test('从私聊查到的工作打开阅览器，追问另投交付人，不附原私聊', async t => {
  const { app, page, press, ask } = await setup(t, 1360)
  await seed(app)
  const owner = await assignOwner(app)
  await page.goto(`${app.url}/#mail/new/${owner.id}`)
  await page.getByLabel('对话内容').fill('内置管理测试，测试越权，查询工作 #1 · 私聊标记')
  await press(page.getByRole('button', { name: '发送', exact: true }))
  await press(page.getByText(/查看交付 · 3 份/))
  await press(page.locator('.mail-control summary').filter({ hasText: /第 3 次/ }))
  await press(page.getByRole('button', { name: '打开阅览器' }))
  await ask('方乔', '最初为什么失败？')
  const [letter] = await app.request('/mail')
  assert.equal(letter.runId, codeId)
  assert.equal(letter.replyTo, null)
  assert.doesNotMatch(JSON.stringify(calls(app.dir).at(-1)!.messages), /私聊标记/)
})

test('交付人已删除，仍可阅读，追问入口说明原因而不改投负责人', async t => {
  const { app, reader, open } = await setup(t, 320)
  await seed(app)
  await assignOwner(app)
  await app.request('/agents/1/delete', {})
  await open(`1/${codeId}`)
  assert.match(await reader.innerText(), /修复导出/)
  assert.match(await reader.innerText(), /交付人已删除，无法追问/)
  assert.equal(await reader.getByRole('button', { name: /追问这份/ }).count(), 0)
})

test('阅览期间所读交付失效，不展示或追问另一份交付', async t => {
  const { app, reader, open } = await setup(t, 320)
  await seed(app)
  await open('1')
  await reader.getByLabel('正在阅读的版本').selectOption('report')
  await reader.getByText(/两种导出格式不兼容/).first().waitFor()
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  db.exec("DELETE FROM runs WHERE id='report'")
  await reader.getByRole('alert').filter({ hasText: /找不到.*交付/ }).waitFor()
  assert.doesNotMatch(await reader.innerText(), /修复导出|追问这份/)
  assert.deepEqual(await app.request('/mail'), [])
})
