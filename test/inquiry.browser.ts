import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { contentDigest } from '../src/artifacts/store.ts'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { chromium, type Locator } from 'playwright-core'
import { historicalDeliveries } from './historical-deliveries.ts'
import { assignOwner, codeId, revision, seed } from './artifact-fixture.ts'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import type { Run, Task } from '../src/model.ts'

async function setup(t: TestContext, width: number, dir?: string) {
  const app = await launch(dir)
  t.after(app.close)
  const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const phone = width <= 390
  const page = await browser.newPage({ viewport: { width, height: width === 320 ? 568 : phone ? 844 : width === 1440 ? 960 : 840 }, hasTouch: phone })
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

for (const width of [1440, 390, 320]) test(`历史双稿选末段，分支追问后回原处 · ${width}px`, async t => {
  const { app, page, reader, open, ask, press, records } = await setup(t, width)
  await seed(app)
  const samples: { taskId: number; cycle: number; id: string; output: string }[] = process.env.ARTIFACT_SAMPLES
    ? JSON.parse(readFileSync(process.env.ARTIFACT_SAMPLES, 'utf8'))
    : ['3db4e8a5', '8f96a869'].map((id, i) => ({ id, taskId: 8, cycle: 0, output: JSON.stringify({ n: i, boundary: `限定范围${i}` }) }))
  const [first, second] = ['3db4e8a5', '8f96a869'].map(prefix => samples.find(s => s.taskId === 8 && s.cycle === 0 && s.id.startsWith(prefix))!)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  for (const { id, output } of [first, second]) db.prepare(`INSERT INTO runs(id,requestId,taskId,executor,agentId,startedAt,status,output)
    SELECT ?,?,taskId,executor,agentId,startedAt,status,? FROM runs WHERE id='report'`).run(id, id, output)
  historicalDeliveries(db, [first.id, second.id])
  const before = await records()
  await open('1/' + first.id)
  await reader.getByLabel('对照版本').selectOption(second.id)
  const main = reader.getByRole('region', { name: '正在阅读' })
  await main.getByLabel('搜索正文').fill('boundary')
  await press(main.getByRole('button', { name: '查找下一节' }))
  const selected = main.locator('article[aria-current=true]')
  await press(selected.getByRole('button', { name: '选中此段' }))
  const sectionId = await selected.getAttribute('data-section')
  const expected = JSON.parse(first.output).boundary
  assert.ok((await selected.innerText()).includes(expected))
  const side = reader.getByRole('region', { name: '对照' })
  await press(side.getByRole('button', { name: '选中此段' }).first())
  assert.equal(await selected.getByRole('button', { name: '选中此段' }).getAttribute('aria-pressed'), 'true')
  if (process.env.ARTIFACT_SAMPLES) await page.screenshot({ path: `.scratch/selected-${width}.png` })
  await ask('方乔', '请解释末段')
  for (const question of ['第一分支', '第二分支']) {
    if (question === '第二分支') await press(page.getByRole('button', { name: '追问', exact: true }).first())
    await page.getByLabel('追问内容').fill(question)
    await press(page.getByRole('button', { name: '发送追问' }))
    await page.locator('.mail-question').filter({ hasText: question }).waitFor()
    await page.locator('.mail-answer').nth(1).waitFor()
  }
  const [b, a, root] = await app.request('/mail')
  assert.equal(b.replyTo, root.id)
  assert.equal(a.replyTo, root.id)
  assert.ok(root.anchor)
  assert.equal(root.anchor.sectionId, sectionId)
  assert.equal(root.anchor.runId, first.id)
  assert.deepEqual(b.anchor, root.anchor)
  const prompts = calls(app.dir)
  assert.equal(prompts.length, 3)
  for (const { messages } of prompts) {
    const transcript = JSON.stringify(messages)
    assert.ok(transcript.includes(expected) && !transcript.includes(second.id))
  }
  assert.ok(!JSON.stringify(prompts.at(-1)!.messages).includes('第一分支'))
  await press(page.getByRole('link', { name: '回到所读片段' }))
  await main.locator('[data-located]').waitFor()
  assert.equal(await selected.getAttribute('data-section'), sectionId)
  assert.ok((await selected.innerText()).includes(expected))
  assert.equal(await reader.getByLabel('正在阅读的版本').inputValue(), first.id)
  assert.deepEqual(await records(), before)
  if (process.env.ARTIFACT_SAMPLES) await page.screenshot({ path: `.scratch/returned-${width}.png` })
})

async function seedManuscript(t: TestContext, app: Awaited<ReturnType<typeof launch>>) {
  await seed(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const manifest = JSON.stringify({ formatVersion: 1, title: '双段', assets: [], sections: [
    { id: 'first', title: '首段', blocks: [{ id: 'intro', kind: 'text', text: '开头原文' }] },
    { id: 'last', title: '末段', blocks: [{ id: 'rule', kind: 'text', text: '所读新稿原文' }] },
  ] })
  db.prepare(`INSERT INTO artifacts SELECT id,taskId,cycle,executor,NULL,revision,?,? FROM runs WHERE id='report'`)
    .run(manifest, contentDigest(manifest))
}

for (const width of [1440, 390, 320]) test(`追问打开后搜索才命中另一段，仍发送打开时的选段 · ${width}px`, async t => {
  const { app, page, reader, open, press } = await setup(t, width)
  await seedManuscript(t, app)
  const pending = Promise.withResolvers<void>()
  await page.route('**/artifact/sections/last?*', async route => {
    await pending.promise
    await route.continue()
  })
  await open('1/report')
  await press(reader.locator('[data-block=intro] button'))
  await reader.getByLabel('搜索正文').fill('所读新稿原文')
  await press(reader.getByRole('button', { name: '查找下一节' }))
  await reader.getByText('正在搜索…').waitFor()
  await press(reader.getByRole('button', { name: '追问这份成果' }))
  const form = page.getByRole('dialog', { name: '向方乔追问' })
  await form.getByLabel('追问内容').fill('请解释首段')
  pending.resolve()
  await page.locator('[data-block=rule][data-located]').waitFor()
  await press(form.getByRole('button', { name: '发送追问' }))
  await page.locator('.mail-answer').waitFor()
  const [letter] = await app.request('/mail')
  assert.deepEqual(letter.anchor, { runId: 'report', sectionId: 'first', blockId: 'intro' })
  assert.match(calls(app.dir)[0].input, /开头原文/)
})

for (const width of [1440, 390, 320]) for (const action of ['追问这份成果', '提出意见']) test(`阶段交付搜索仍可定位，${action}不附片段 · ${width}px`, async t => {
  const { app, page, reader, open, press } = await setup(t, width)
  await seed(app)
  await assignOwner(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { timeout: 5000 })
  t.after(() => db.close())
  db.exec(`INSERT INTO delivery_documentation VALUES('report','[]',1);
    UPDATE runs SET output='{"末段":"正文末段保留"}' WHERE id='report'`)
  await open('1/report')
  await reader.getByLabel('搜索正文').fill('正文末段保留')
  await press(reader.getByRole('button', { name: '查找下一节' }))
  await reader.locator('.art-body [data-located]').filter({ hasText: '正文末段保留' }).waitFor()
  assert.equal(await reader.getByRole('button', { name: '选中此段' }).count(), 0)
  assert.doesNotMatch(await reader.locator('.art-actions').innerText(), /已选片段/)
  await press(reader.getByRole('button', { name: action }))
  const inquiry = action === '追问这份成果'
  const form = page.getByRole('dialog', { name: inquiry ? '向方乔追问' : action })
  await form.getByLabel(inquiry ? '追问内容' : '你的意见').fill('请解释结论')
  const receipt = page.waitForResponse(`**/api/tasks/1/${inquiry ? 'inquiry' : 'runs'}`)
  await press(form.getByRole('button', { name: inquiry ? '发送追问' : '确认启动补充' }))
  const response = await receipt
  const body = response.request().postDataJSON()
  assert.equal((inquiry ? body : body.review).anchor, undefined)
  assert.ok(response.ok())
  assert.equal(inquiry ? body.runId : body.sourceRunId, 'report')
  const { id } = await response.json()
  if (inquiry) {
    await page.locator('.mail-answer').waitFor()
    const [letter] = await app.request('/mail')
    assert.equal(letter.id, id)
    assert.equal(letter.anchor, undefined)
  } else {
    const row = db.prepare('SELECT feedback FROM runs WHERE id=?').get(id)
    assert.equal(JSON.parse(String(row?.feedback)).anchor, undefined)
  }
})

for (const width of [1440, 390, 320]) test(`封存新稿同版副窗只联动定位，追问仍引用主窗原文并返回相同区块 · ${width}px`, async t => {
  const { app, page, reader, open, ask, press } = await setup(t, width)
  await seedManuscript(t, app)
  await open('1/report')
  const main = reader.getByRole('region', { name: '正在阅读' })
  const side = reader.getByRole('region', { name: '对照' })
  const chosen = main.locator('[data-block=rule] button')
  await press(chosen)
  await press(reader.getByRole('button', { name: '副窗' }))
  await press(side.getByRole('button', { name: '摘要', exact: true }))
  await press(side.locator('.reader-excerpt').filter({ hasText: '首段' }))
  await main.locator('[data-block=intro][data-located]').waitFor()
  assert.equal(await chosen.getAttribute('aria-pressed'), 'true')
  assert.equal(await main.locator('[data-block=intro] button').getAttribute('aria-pressed'), 'false')
  await ask('方乔', '解释新稿')
  assert.match(calls(app.dir)[0].input, /所读新稿原文/)
  assert.doesNotMatch(calls(app.dir)[0].input, /两种导出格式/)
  await press(page.getByRole('link', { name: '回到所读片段' }))
  await reader.locator('[data-block=rule][data-located]').waitFor()
})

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
    historicalDeliveries(db, [id])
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

for (const width of [1360, 320]) test(`同一话题：切到同人同树的另一版，新交付、验收和刷新后继续追问，回到原交付 · ${width}px`, async t => {
  const { app, page, reader, open, ask, press, records } = await setup(t, width)
  await seed(app)
  await assignOwner(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  try {
    db.prepare(`INSERT INTO runs(id,requestId,taskId,executor,agentId,startedAt,status,access,revision,output,cwd)
      SELECT 'same','same',taskId,executor,agentId,startedAt,status,access,revision,'同树版不需重试',cwd FROM runs WHERE id=?`).run(codeId)
    db.prepare("INSERT INTO revisions SELECT 'same',data FROM revisions WHERE runId=?").run(codeId)
    historicalDeliveries(db, ['same'])
  } finally { db.close() }
  await open('1/' + codeId)
  await ask('方乔', '甲的重试依据？')
  const firstAnswer = await page.locator('.mail-answer').innerText()
  assert.match(firstAnswer, /首次失败/)
  await press(page.getByRole('button', { name: '收起对话' }))
  await page.getByLabel('切换执行记录').selectOption('same')
  await page.waitForURL('**/#desk/1/same')
  const later = await app.request('/tasks/1/runs', { agentId: 1, requestId: 'later' })
  const latest = await waitRun(app, later.id, run => run.status === 'succeeded')
  await app.request('/tasks/1/accept', { runId: codeId, revision: revision.tree })
  const before = await records()
  await page.reload()
  await page.getByRole('button', { name: '重新打开' }).waitFor()
  assert.equal(await page.getByLabel('切换执行记录').inputValue(), 'same')
  const pending = await page.locator('nav b').allTextContents()
  if (width === 320) await press(page.getByRole('button', { name: '对话', exact: true }))
  await press(page.getByRole('button', { name: /甲的重试依据/ }))
  const follow = page.getByLabel('追问内容')
  await follow.fill('刚才说的首次失败，之后呢？')
  assert.equal(await page.getByLabel('本话题 MCP 工具').count(), 0)
  await press(page.getByRole('button', { name: '发送追问' }))
  await page.locator('.mail-answer').nth(1).filter({ hasText: '之后呢' }).waitFor()
  assert.equal(await page.locator('.mail-answer').first().innerText(), firstAnswer)
  const [second, first] = await app.request('/mail')
  assert.equal(second.replyTo, first.id)
  assert.equal(second.runId, codeId)
  const input = calls(app.dir).at(-1)!.messages.map((m: { content: string }) => m.content).join("\n")
  assert.ok(input.includes(first.answer) && input.includes('修复导出') && input.includes(revision.tree))
  assert.doesNotMatch(input, /同树版不需重试/)
  assert.ok(!input.includes(latest.output))
  await press(page.getByRole('link', { name: /回到原交付/ }))
  await page.waitForURL(`**/#desk/1/${codeId}`)
  await press(page.getByRole('button', { name: '打开阅览器' }))
  assert.equal(await reader.getByLabel('正在阅读的版本').inputValue(), codeId)
  await reader.getByText(/首次失败/).first().waitFor()
  assert.deepEqual(await records(), before)
  assert.deepEqual(await page.locator('nav b').allTextContents(), pending)
})

for (const width of [1360, 320]) test(`已验收的独立、子任务及整体报告：只收解释，不重开；私聊带所读版本，不自动发送全稿 · ${width}px`, async t => {
  const { app, page, open, ask, press, records } = await setup(t, width)
  const { request } = app
  const { agentId } = await prepare(app)
  const parent = await request('/tasks', { goal: '核对启动条件' })
  const child = await request(`/tasks/${parent.id}/children`, { goal: '无缓存断网实验' })
  const single = await request('/tasks', { goal: '有缓存断网实验' })
  const team = await request(`/tasks/${parent.id}/team`, { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const reports: Run[] = []
  for (const { id } of [child, parent, single]) {
    const root = `/tasks/${id}`
    const transferId = id === parent.id ? team.teamChanges[0].id : undefined
    const run = await request(root + '/runs', { agentId, transferId, requestId: 'report' })
    const report = await waitRun(app, run.id, r => r.status === 'succeeded')
    assert.equal(!!report.overall, id === parent.id)
    assert.equal(report.submission?.kind, 'formal')
    if (id === parent.id) {
      assert.equal(report.overall!.reviewIds.length, 1)
      assert.equal(report.overall!.checks[0].evidence, reports[0].output)
      assert.deepEqual(report.overall!.gaps, [])
      assert.ok(report.output.includes(reports[0].output))
    }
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
    await page.getByLabel('追问内容').fill('上一封的判断适用哪些情况？')
    await press(page.getByRole('button', { name: '发送追问' }))
    await page.locator('.mail-answer').nth(1).filter({ hasText: '上一封的判断' }).waitFor()
    const [reply, original] = await request('/mail')
    assert.equal(reply.runId, report.id)
    assert.ok(calls(app.dir).at(-1)!.messages.some((m: { content: string }) => m.content === original.answer))
    await press(page.getByRole('button', { name: '收起对话' }))
    await page.getByRole('button', { name: '重新打开' }).waitFor()
    assert.equal(await page.locator('nav b').count(), 0)
  }
  assert.deepEqual(await records(), before)
  await press(page.getByTitle(`北辰 · 私聊，带上工作 #${single.id} 与所读交付`))
  await page.getByLabel('对话内容').fill('周末好！')
  await press(page.getByRole('button', { name: '发送', exact: true }))
  await page.locator('.mail-answer').filter({ hasText: '周末好！' }).waitFor()
  const [chat] = await request('/mail')
  assert.equal(chat.taskId, null)
  assert.equal(chat.runId, null)
  assert.equal(chat.context.taskId, single.id)
  assert.equal(chat.context.runId, reports.at(-1)!.id)
  const plain = calls(app.dir).at(-1)!
  assert.ok(plain.input.includes(`工作 #${single.id} · 有缓存断网实验`))
  assert.ok(plain.input.includes(reports.at(-1)!.id))
  assert.doesNotMatch(JSON.stringify(plain.messages), /日志 [AB]|核对启动条件|份的依据|上一封的判断/)
})

test('原话题保留回信；引用失效或交付人不可用时明确说明，不切换到最新交付', async t => {
  const previous = await launch()
  try {
    await seed(previous)
    await assignOwner(previous)
    await previous.request('/tasks/1/inquiry', { requestId: 'original', runId: 'report', question: '比较的依据？' })
    await t.waitFor(async () => assert.equal((await previous.request('/mail'))[0].status, 'succeeded'), { timeout: 10000 })
  } finally { await previous.close() }
  const db = new DatabaseSync(join(previous.dir, 'board.sqlite'))
  try {
    db.exec("DELETE FROM delivery_submissions WHERE runId='report'; UPDATE runs SET status='failed' WHERE id='report'")
  } finally { db.close() }
  const { app, page, open, ask } = await setup(t, 320, previous.dir)
  const [original] = await app.request('/mail')
  await page.goto(`${app.url}/#mail/${original.id}`)
  await page.locator('.mail-answer').filter({ hasText: '比较的依据' }).waitFor()
  await page.getByRole('alert').filter({ hasText: /找不到.*交付/ }).waitFor()
  assert.equal(await page.getByLabel('追问内容').count(), 0)
  assert.equal(await page.locator('.mail-origin a').count(), 0)
  await assert.rejects(app.request('/tasks/1/inquiry', {
    requestId: 'stale', runId: 'report', replyTo: original.id, question: '还有呢？',
  }), /找不到.*交付/)
  await open(`1/${codeId}`)
  await ask('方乔', '本次修复如何验证？')
  await app.request('/agents/1/delete', {})
  await page.getByRole('alert').filter({ hasText: /原交付人.*不可用/ }).waitFor()
  assert.equal(await page.getByLabel('追问内容').count(), 0)
  assert.equal((await app.request('/mail')).length, 2)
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
  db.exec("DELETE FROM delivery_submissions WHERE runId='report'; DELETE FROM runs WHERE id='report'")
  await reader.getByRole('alert').filter({ hasText: /找不到.*交付/ }).waitFor()
  assert.doesNotMatch(await reader.innerText(), /修复导出|追问这份/)
  assert.deepEqual(await app.request('/mail'), [])
})
