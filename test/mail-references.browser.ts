import assert from 'node:assert/strict'
import { join } from 'node:path'
import { renameSync, writeFileSync } from 'node:fs'
import { catalogFixture, packages, sample } from './artifact-catalog-fixture.ts'
import { contentDigest } from '../src/artifacts/store.ts'
import type { ArtifactVersion } from '../src/artifacts/versions.ts'
import { DatabaseSync } from 'node:sqlite'
import { seed } from './artifact-fixture.ts'
import test from 'node:test'
import { chromium, type Locator, type Page } from 'playwright-core'
import { calls, launch, prepare } from './fixture.ts'

for (const width of [1440, 390]) test(`两版报价与旧信只进原分支，答复另指原件 · ${width}`, { timeout: 75000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const other = await app.request('/agents', { name: '乔木', role: '复核', provider: 'lab', model: 'scout' })
  await app.request('/mail', { requestId: 'old', agentId: other.id, question: '不外传的前句。\n只参考美元。\n内部预算。' })
  const exit = '退出期为' + width + '天'
  const clause = '条款：按月计费。'
  const table = '| 美元 | 820 |'
  const text = [clause, ...Array(55).fill('报价说明'), exit, clause].join('\n')
  const project = await app.request('/projects', { name: '报价核对' })
  const first = await app.request('/artifacts', { requestId: 'one', title: '报价', text, projectId: project.id })
  assert.equal(first.projectId, project.id)
  const second = await app.request('/artifacts', { requestId: 'two', title: '报价', text: [clause, table, '退出期为三天'].join('\n'), parent: first })
  const browser = await chromium.launch({ executablePath: process.env.CHROME, channel: 'chrome' })
  t.after(() => browser.close())
  const phone = width < 600
  const options = { viewport: { width, height: phone ? 844 : 900 }, hasTouch: phone, isMobile: phone }
  const page = await browser.newPage(options)
  page.setDefaultTimeout(5000)
  const press = (el: Locator) => phone ? el.tap() : el.press('Enter')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const snap = async (name: string, p = page) => {
    if (process.env.MAIL_EVIDENCE) await p.screenshot({ path: join(process.env.MAIL_EVIDENCE, `${width}-${name}.png`) })
  }
  const version = (v: typeof first) => `${app.url}/#artifacts/${v.artifactId}/${v.versionId}`
  await page.goto(`${app.url}/#artifacts/project/${project.id}`)
  await press(page.locator(`.version-list a[href$="${first.versionId}"]`))
  await page.waitForURL(version(first))
  await page.locator('[data-block]').waitFor()
  await snap('before')
  await press(button('对话'))
  await press(button('找北辰聊聊'))
  const editor = page.getByLabel('对话内容', { exact: true })
  await editor.waitFor()
  async function addLine(line: string) {
    if (phone) await press(button('收起对话'))
    await press(page.getByText('引用文稿', { exact: true }))
    const choice = page.getByRole('button', { name: line, exact: true }).first()
    if (phone) await choice.tap()
    else await choice.dragTo(editor)
  }
  await addLine(clause)
  const refs = page.locator('.mail-composer .ref-item')
  await refs.first().waitFor()
  if (phone) await press(button('收起对话'))
  await press(page.locator(`nav a[href$="${second.versionId}"]`))
  await page.locator(`[data-version-id="${second.versionId}"]`).waitFor()
  if (phone) await press(button('对话'))
  await addLine(table)
  await refs.nth(1).waitFor()
  await press(page.getByText('引用所见', { exact: true }))
  await page.getByLabel('材料来源').selectOption({ label: '旧消息' })
  const quote = button('只参考美元。')
  if (phone) await quote.tap()
  else await quote.dragTo(editor)
  await refs.nth(2).waitFor()
  await editor.fill('查原稿的退出期')
  await snap('three')
  await press(button('返回同事与话题'))
  await press(button('找乔木聊聊'))
  assert.equal(await refs.count(), 0)
  assert.equal(await editor.inputValue(), '')
  await press(button('返回同事与话题'))
  await press(button('找北辰聊聊'))
  assert.equal(await refs.count(), 3)
  await press(button('收起对话'))
  await press(button('从这版另存'))
  await page.getByLabel('文稿正文').fill('报价已改')
  await press(button('保存候选'))
  await page.getByText('报价已改', { exact: true }).waitFor()
  await press(button('对话'))
  assert.equal(await editor.inputValue(), '查原稿的退出期')
  const sent = page.waitForResponse(r => r.url().endsWith('/api/mail') && r.request().method() === 'POST')
  await press(button('发送'))
  await page.evaluate(() => { location.hash = '#home' })
  const mail = await (await sent).json()
  assert.equal(mail.agentId, agentId)
  assert.deepEqual(mail.context.references.map((r: { excerpt: string }) => r.excerpt), [clause, table, '只参考美元。'])
  assert.deepEqual(mail.context.references.slice(0, 2).map((r: typeof first) => r.versionId), [first.versionId, second.versionId])
  const fresh = await browser.newPage(options)
  fresh.setDefaultTimeout(6000)
  await fresh.goto(`${app.url}/#mail/${mail.id}`)
  const link = fresh.locator('.mail-turn').last().getByRole('link').filter({ hasText: exit })
  await link.waitFor()
  const input = calls(app.dir).at(-1)!
  assert.doesNotMatch(JSON.stringify(input.messages), /不外传|内部预算|报价已改|退出期为/)
  for (const part of [clause, table, '只参考美元。']) assert.ok(input.input.includes(part))
  await snap('reply', fresh)
  await (phone ? link.tap() : link.click())
  const mark = fresh.locator(`[data-version-id="${first.versionId}"] mark`)
  assert.equal(await mark.innerText(), exit)
  assert.equal(await fresh.locator('[data-block]').textContent(), text)
  assert.ok(await mark.evaluate(m => m.getBoundingClientRect().top > 0 && m.getBoundingClientRect().bottom <= innerHeight))
  await snap('return', fresh)
  assert.deepEqual(await app.request('/tasks'), [])

  // Warm return above. Start on the browser click, not on Playwright's wait for the link.
  const samples = []
  for (let i = 0; i < 30; i++) {
    await fresh.goto(`${app.url}/#mail/${mail.id}`)
    await link.waitFor()
    assert.equal(await fresh.locator('.cite-plate').count(), 4)
    assert.equal(await mark.count(), 0)
    await link.evaluate((el, { exit, versionId }) => {
      performance.clearResourceTimings()
      el.addEventListener('click', e => {
        const start = e.timeStamp
        function check() {
          const hit = document.querySelector(`[data-version-id="${versionId}"] mark`)
          const box = hit?.getBoundingClientRect()
          if (hit?.textContent !== exit || !box || box.top < 0 || box.bottom > innerHeight) {
            if (performance.now() - start < 1500) requestAnimationFrame(check)
            return
          }
          requestAnimationFrame(() => performance.measure('located', { start, end: performance.now() }))
        }
        requestAnimationFrame(check)
      }, { once: true })
      performance.clearMeasures('located')
    }, { exit, versionId: first.versionId })
    await (phone ? link.tap() : link.click())
    await fresh.waitForFunction(() => performance.getEntriesByName('located').length === 1)
    const sample = await fresh.evaluate(id => {
      const measure = performance.getEntriesByName('located')[0]
      const requests = (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).filter(r => r.name.endsWith('/versions/' + id))
      return { ms: measure.duration, requests: requests.length, received: requests[0]?.responseEnd - measure.startTime,
        status: requests[0]?.responseStatus, bytes: requests[0]?.decodedBodySize }
    }, first.versionId)
    assert.equal(sample.requests, 1)
    assert.equal(sample.status, 200)
    assert.ok(sample.bytes > 0 && sample.received > 0 && sample.received < sample.ms)
    assert.equal(await fresh.locator('[data-block]').textContent(), text)
    samples.push(sample)
  }
  const times = samples.map(s => s.ms).sort((a,b) => a - b)
  const results = { width, node: process.version, browser: browser.version(), min: times[0], median: (times[14] + times[15]) / 2,
    p95: times[28], max: times[29], samples }
  if (process.env.MAIL_EVIDENCE) writeFileSync(join(process.env.MAIL_EVIDENCE, `${width}-latency.json`), JSON.stringify(results, null, 2))
  t.diagnostic(JSON.stringify({ ...results, samples: samples.length }))
  assert.ok(results.max <= 1000)

  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  try { db.prepare('UPDATE artifact_versions SET manifest=NULL WHERE versionId=?').run(first.versionId) } finally { db.close() }
  await fresh.reload()
  const fallback = fresh.getByRole('alert').filter({ hasText: '仅显示保存的片段' })
  assert.ok((await fallback.innerText()).includes(exit))
  assert.equal(await fresh.locator('[data-block]').count(), 0)
  await snap('missing', fresh)
  assert.deepEqual(await app.request('/tasks'), [])
})

for (const [width, remove] of [[1440, '移除第 1 项'], [390, '移除上下文']] as const) {
  test(`文稿旁${remove}后只发问题，下一封未选才附上现场 · ${width}`, { timeout: 30000 }, async t => {
    const app = await launch()
    t.after(app.close)
    await prepare(app)
    const text = '只在私稿出现的费率 13.5%'
    const version = await app.request('/artifacts', { requestId: 'v1', title: '报价', text })
    const browser = await chromium.launch({ executablePath: process.env.CHROME, channel: 'chrome' })
    t.after(() => browser.close())
    const phone = width === 390
    const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: phone, isMobile: phone })
    page.setDefaultTimeout(5000)
    const press = (el: Locator) => phone ? el.tap() : el.click()
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const editor = page.getByLabel('对话内容', { exact: true })
    await page.goto(`${app.url}/#artifacts/${version.artifactId}/${version.versionId}`)
    await press(page.getByText('引用文稿', { exact: true }))
    await press(button(text))
    await press(button('找北辰聊聊'))
    await press(button(remove))
    assert.equal(await page.locator('.ref-item').count(), 0)
    await editor.fill('只发这个问题')
    await press(button('发送'))
    await page.locator('.mail-answer').waitFor()
    assert.equal((await app.request('/mail'))[0].context, undefined)
    assert.doesNotMatch(JSON.stringify(calls(app.dir)[0].messages), /私稿出现的费率/)
    if (process.env.MAIL_EVIDENCE) await page.screenshot({ path: join(process.env.MAIL_EVIDENCE, `${width}-removed.png`) })
    await editor.fill('这里呢')
    await press(button('发送'))
    await page.locator('.mail-answer').nth(1).waitFor()
    const [visible] = (await app.request('/mail'))[0].context.references
    assert.equal(visible.versionId, version.versionId)
    assert.equal(visible.excerpt, text)
    assert.ok(calls(app.dir)[1].input.includes(text))
    assert.deepEqual(await app.request('/tasks'), [])
  })
}

test('直接拖动正文中的几个字，只带对应的字符范围', { timeout: 25000 }, async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const version = await app.request('/artifacts', { requestId: 'v1', title: '报价', text: '保留。仅选其中。不要后句。' })
  const browser = await chromium.launch({ executablePath: process.env.CHROME, channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(4000)
  await page.goto(`${app.url}/#artifacts/${version.artifactId}/${version.versionId}`)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('对话').click()
  await button('找北辰聊聊').click()
  const editor = page.getByLabel('对话内容', { exact: true })
  const dest = (await editor.boundingBox())!
  const pos = await page.locator('[data-block]').evaluate(el => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    const s = window.getSelection()!
    s.setBaseAndExtent(el.firstChild!, 3, el.firstChild!, 7)
    const box = s.getRangeAt(0).getBoundingClientRect()
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  })
  await page.mouse.move(pos.x, pos.y)
  await page.mouse.down()
  await page.waitForTimeout(250) // macOS requires a hold before dragging a text selection.
  await page.mouse.move(dest.x + 20, dest.y + 16, { steps: 16 })
  await page.mouse.move(dest.x + 21, dest.y + 16)
  await page.mouse.up()
  await page.locator('.ref-item').waitFor()
  assert.equal(await editor.inputValue(), '')
  await editor.fill('只看本句')
  await button('发送').click()
  await page.locator('.mail-answer').waitFor()
  const [ref] = (await app.request('/mail'))[0].context.references
  assert.equal(ref.start, 3)
  assert.equal(ref.excerpt, '仅选其中')
})

test('撤掉项目视图后从答复回封存原件，换同名版本也不猜位置', { timeout: 35000 }, async t => {
  const initial = await launch()
  const { db, start } = await catalogFixture(initial)
  const { id } = start()
  const raw = '首款 800 元。\n退出期为十天。'
  try {
    packages(initial.project, [sample('first')])
    const source = JSON.parse(String(db.prepare('SELECT manifest FROM artifacts WHERE runId=?').get(id)!.manifest))
    source.sections[0].blocks[0].text = raw
    const manifest = JSON.stringify(source)
    db.prepare('UPDATE artifacts SET manifest=?, digest=? WHERE runId=?').run(manifest, contentDigest(manifest), id)
  } finally { db.close(); await initial.close() }
  const app = await launch(initial.dir)
  t.after(app.close)
  const path = `/runs/${id}/artifact`
  assert.equal((await app.request(path)).catalog.views[0].name, 'first')
  const taskList = await app.request('/tasks')
  const version = (await app.request('/artifacts') as ArtifactVersion[]).find(v => v.runId === id)!
  const old = { kind: 'document', artifactId: version.artifactId, versionId: version.versionId,
    sectionId: 's', blockId: 'b', start: 0, excerpt: '首款 800 元。' }
  const letter = await app.request('/mail', { agentId: 1, question: '查原稿的退出期', requestId: 'quote', context: { references: [old] } })
  renameSync(join(app.project, 'artifact-views'), join(app.dir, 'withdrawn'))
  assert.equal((await app.request(path)).catalog, undefined)
  await app.request(`/mail/${letter.id}/wake`, {})
  const browser = await chromium.launch({ executablePath: process.env.CHROME, channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  await page.goto(`${app.url}/#mail/${letter.id}`)
  await page.getByRole('link').filter({ hasText: '答复指向' }).click()
  assert.equal(await page.locator('[data-block] mark').innerText(), '退出期为十天。')
  assert.equal(await page.locator('[data-block]').textContent(), raw)
  assert.deepEqual(await app.request('/tasks'), taskList)
  const other = await app.request('/artifacts', { requestId: 'lookalike', title: version.title, text: raw })
  await page.goto(`${app.url}/#artifacts/${other.artifactId}/${other.versionId}/reply/${letter.id}/0`)
  await page.getByText(/没有可核对的对应位置/).waitFor()
  assert.equal(await page.locator('mark').count(), 0)
})

test('同事的兄弟分支不共用选区；未手选时发送才固定版本、排序和可见行', { timeout: 45000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  async function branch(question: string, replyTo?: number) {
    const { id } = await app.request('/mail', { requestId: question, agentId, question, replyTo })
    await app.request(`/mail/${id}/wake`, {})
    await t.waitFor(async () => assert.equal((await app.request('/mail'))[0].status, 'succeeded'), { timeout: 6000 })
    return id
  }
  const root = await branch('共同前提')
  const original = await branch('第一分支', root)
  const sibling = await branch('同人的其他分支', root)
  const text = ['重复位置', ...Array.from({ length: 80 }, (_, i) => `说明第${i}行`), '重复位置'].join('\n')
  const v1 = await app.request('/artifacts', { requestId: 'one', title: '报价', text })
  const v2 = await app.request('/artifacts', { requestId: 'two', title: '报价', text: text.replaceAll('说明', '计价'), parent: v1 })
  const browser = await chromium.launch({ executablePath: process.env.CHROME, channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(5000)
  const editor = page.getByLabel('对话内容', { exact: true })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const mail = async (id: number) => {
    await page.goto(`${app.url}/#mail/${id}`)
    await page.locator(`.mail-answer[data-mail-id="${id}"]`).waitFor()
    await editor.waitFor()
  }
  const version = (v: typeof v1) => `${app.url}/#artifacts/${v.artifactId}/${v.versionId}`
  await mail(original)
  await page.goto(version(v1))
  await page.locator('[data-block]').evaluate(el => {
    const node = el.firstChild!
    const pos = node.textContent!.lastIndexOf('重复位置')
    window.getSelection()!.setBaseAndExtent(node, pos, node, pos + 4)
    window.scrollTo(0, document.body.scrollHeight)
  })
  await button('带入私聊').waitFor()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await page.locator('.ref-item').waitFor()
  await editor.fill('这句重复了')
  await mail(sibling)
  assert.equal(await page.locator('.ref-item').count(), 0)
  assert.equal(await editor.inputValue(), '')
  await page.goto(version(v1))
  await page.locator('[data-block]').waitFor()
  await button('对话').click()
  await editor.fill('这里呢')
  await page.locator(`nav a[href$="${v2.versionId}"]`).click()
  await page.locator(`[data-version-id="${v2.versionId}"]`).waitFor()
  await page.getByLabel('版本顺序').selectOption('oldest')
  await page.evaluate(() => window.scrollTo(0, 1450))
  const sending = page.waitForRequest(r => r.url().endsWith('/api/mail') && r.method() === 'POST')
  await button('发送').click()
  await page.getByLabel('版本顺序').selectOption('newest')
  await page.goto(version(v1))
  const body = (await sending).postDataJSON()
  assert.equal(body.replyTo, sibling)
  const [visible] = body.context.references
  assert.equal(visible.versionId, v2.versionId)
  assert.equal(visible.order, 'oldest')
  assert.match(visible.excerpt, /^计价第\d+行/)
  assert.equal(visible.start, text.replaceAll('说明', '计价').indexOf(visible.excerpt))
  await t.waitFor(async () => assert.equal((await app.request('/mail'))[0].status, 'succeeded'), { timeout: 6000 })
  assert.doesNotMatch(JSON.stringify(calls(app.dir).at(-1)!.messages), /重复位置|第一分支/)
  await mail(original)
  assert.equal(await editor.inputValue(), '这句重复了')
  await button('发送').click()
  await page.locator('a.cite-plate').click()
  const mark = page.locator('[data-block] mark')
  assert.equal(await mark.textContent(), '重复位置')
  assert.equal(await mark.evaluate(m => m.previousSibling?.textContent?.length), text.lastIndexOf('重复位置'))
  assert.deepEqual(await app.request('/tasks'), [])
})

test('文稿行末跨过 600 个 UTF-16 单元时只发原文，不制造替换符', { timeout: 25000 }, async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const prefix = 'a'.repeat(599)
  const version = await app.request('/artifacts', { requestId: 'emoji', title: '长行', text: prefix + '🌿尾句' })
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto(`${app.url}/#artifacts/${version.artifactId}/${version.versionId}`)
  await page.getByText('引用文稿', { exact: true }).click()
  const line = page.locator('.version-spread .ref-picker button').first()
  assert.equal(await line.textContent(), prefix)
  await line.click()
  await button('找北辰聊聊').click()
  const editor = page.getByLabel('对话内容', { exact: true })
  for (const [i, question] of ['指定行', '这里呢'].entries()) {
    await editor.fill(question)
    await button('发送').click()
    await page.locator('.mail-answer').nth(i).waitFor()
    const [ref] = (await app.request('/mail'))[0].context.references
    assert.equal(ref.excerpt, prefix)
    assert.equal(ref.start, 0)
  }
})

test('工作目标在第 600 个 UTF-16 单元截到高代理项，原文前缀仍可发送', { timeout: 25000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const prefix = 'a'.repeat(599)
  const { id } = await app.request('/tasks', { goal: prefix + '🌿尾句' })
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.goto(`${app.url}/#mail/new/${agentId}`)
  await page.getByText('引用所见', { exact: true }).click()
  await page.getByLabel('材料来源').selectOption('工作')
  await page.getByRole('button', { name: prefix, exact: true }).click()
  await page.getByLabel('对话内容', { exact: true }).fill('核对目标')
  const sent = page.waitForResponse(r => r.url().endsWith('/api/mail') && r.request().method() === 'POST')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  assert.equal((await sent).status(), 200)
  await page.locator('.mail-answer').waitFor()
  const [mail] = await app.request('/mail')
  assert.deepEqual(mail.context.references, [{ kind: 'work', taskId: id, excerpt: prefix }])
})

async function mixWithMember(page: Page, target: Locator, start: number, end: number, name: string) {
  await target.scrollIntoViewIfNeeded()
  await target.evaluate((el, [from, to]) => {
    const text = el.firstChild!
    window.getSelection()!.setBaseAndExtent(text, from, text, to)
  }, [start, end])
  await page.getByRole('button', { name: '带入私聊', exact: true }).click()
  await page.locator('.mail-panel').getByRole('button', { name: '找方乔聊聊' }).click()
  await page.getByText('引用所见', { exact: true }).click()
  await page.locator('.ref-picker').getByRole('button', { name: '方乔', exact: true }).click()
  await page.locator('.ref-item').nth(1).waitFor()
  if (process.env.MAIL_EVIDENCE) await page.screenshot({ path: join(process.env.MAIL_EVIDENCE, `${name}.png`) })
  await page.getByLabel('对话内容', { exact: true }).fill('核对选段')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.locator('.mail-answer').waitFor()
}

for (const [name, start, end] of [['第二处', 8, 10], ['跨实体', 2, 6]] as const) {
  test(`实体解码后划选${name}，不误指同文`, { timeout: 25000 }, async t => {
    const app = await launch()
    t.after(app.close)
    await seed(app)
    const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
    try { db.prepare("UPDATE runs SET output=? WHERE id='report'").run('A &amp; 重复、 重复') } finally { db.close() }
    const browser = await chromium.launch({ executablePath: process.env.CHROME })
    t.after(() => browser.close())
    const page = await browser.newPage()
    page.setDefaultTimeout(4500)
    await page.goto(`${app.url}/#desk/1/report`)
    const text = page.locator('.delivery p').filter({ hasText: 'A & 重复、 重复' })
    await mixWithMember(page, text, start, end, name)
    const [mail] = await app.request('/mail')
    const [ref, member] = mail.context.references
    assert.equal(member.kind, 'member')
    if (name === '跨实体') {
      assert.deepEqual(ref, { kind: 'clip', excerpt: '& 重复' })
      return
    }
    assert.deepEqual(ref, { kind: 'evidence', part: 'output', taskId: 1, runId: 'report', start: 12, excerpt: '重复' })
    await page.locator('.cite-plate').filter({ hasText: '交付正文' }).click()
    assert.equal(await page.locator('.delivery mark').evaluate(m => m.previousSibling?.textContent), 'A &amp; 重复、 ')
  })
}

for (const width of [1440, 390]) test(`工作页直接划选后混引成员，保留旧交付中重复文字的原位置 · ${width}`, { timeout: 25000 }, async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  const output = width === 390 ? '前言🌿\r\n\r\n**重复**与**重复** 后文' : '前言🌿\r\n\r\n重复  重复  后文'
  try { db.prepare("UPDATE runs SET output=? WHERE id='report'").run(output) } finally { db.close() }
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: 844 } })
  page.setDefaultTimeout(5000)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto(`${app.url}/#desk/1/report`)
  const paragraph = page.locator('.delivery p').filter({ hasText: '后文' })
  await paragraph.scrollIntoViewIfNeeded()
  await paragraph.evaluate(p => {
    const bold = p.querySelectorAll('strong')[1]
    const text = (bold ?? p).firstChild!
    window.getSelection()!.setBaseAndExtent(text, bold ? 0 : 3, text, bold ? 2 : 7)
  })
  await button('带入私聊').click()
  await page.locator('.mail-panel').getByRole('button', { name: '找方乔聊聊' }).click()
  await page.getByText('引用所见', { exact: true }).click()
  await page.locator('.ref-picker').getByRole('button', { name: '方乔', exact: true }).click()
  await page.locator('.ref-item').nth(1).waitFor()
  if (process.env.MAIL_EVIDENCE) await page.screenshot({ path: join(process.env.MAIL_EVIDENCE, `selection-${width}.png`) })
  await page.getByLabel('对话内容', { exact: true }).fill('看第二处')
  await button('发送').click()
  await page.locator('.mail-answer').waitFor()
  const [mail] = await app.request('/mail')
  assert.deepEqual(mail.context.references[0], { kind: 'evidence', part: 'output', taskId: 1, runId: 'report', start: width === 390 ? 17 : 12, excerpt: '重复' })
  assert.equal(mail.context.references[1].kind, 'member')
})

test('按行引用交付后追加成员，仍定位到重复正文的第二处', { timeout: 25000 }, async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  try { db.prepare("UPDATE runs SET output=? WHERE id='report'").run('重复\r\n重复\r\n末行') } finally { db.close() }
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.goto(`${app.url}/#mail/new/1`)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('引用').click()
  const picker = page.locator('.project-quote')
  await picker.getByLabel('工作', { exact: true }).selectOption('1')
  await picker.getByLabel('引用内容').selectOption('report')
  await picker.getByLabel('起始行').fill('2')
  await picker.getByLabel('结束行').fill('2')
  await button('加入草稿').click()
  await page.getByText('引用所见', { exact: true }).click()
  await button('方乔').click()
  await page.getByLabel('对话内容', { exact: true }).fill('看第二处')
  await button('发送').click()
  await page.locator('.mail-answer').waitFor()
  const [mail] = await app.request('/mail')
  assert.deepEqual(mail.context.references[0], { kind: 'evidence', part: 'output', taskId: 1, runId: 'report', start: 4, excerpt: '重复' })
  assert.equal(mail.context.references[1].kind, 'member')
  await page.locator('.cite-plate').filter({ hasText: '交付正文' }).click()
  const mark = page.locator('.delivery mark')
  assert.equal(await mark.textContent(), '重复')
  assert.equal(await mark.evaluate(m => m.previousSibling?.textContent), '重复\r\n')
})

for (const part of ['output', 'evidence'] as const) test(`从回链高亮处再划选混引，保留字段和第二处位置 · ${part}`, { timeout: 25000 }, async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  try {
    db.prepare("UPDATE runs SET output=?, evidence=? WHERE id='report'").run('重复\n正文前重复尾', '重复\n核验前重复尾')
  } finally { db.close() }
  const proof = { kind: 'evidence', taskId: 1, runId: 'report', part, start: 5, excerpt: '前重复尾' }
  const original = await app.request('/mail', { agentId: 1, question: '原句', requestId: 'original', context: { references: [proof] } })
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const width = part === 'output' ? 1440 : 390
  const page = await browser.newPage({ viewport: { width, height: 844 } })
  page.setDefaultTimeout(4500)
  await page.goto(`${app.url}/#mail/${original.id}`)
  await page.locator('.cite-plate').click()
  const mark = page.locator('.delivery mark')
  assert.equal(await mark.textContent(), proof.excerpt)
  await mixWithMember(page, mark, 1, 3, part)
  const [mail] = await app.request('/mail')
  assert.deepEqual(mail.context.references[0], { ...proof, start: 6, excerpt: '重复' })
  assert.equal(mail.context.references[1].kind, 'member')
  await page.locator('.cite-plate').filter({ hasText: '重复' }).click()
  await mark.filter({ hasText: /^重复$/ }).waitFor()
  assert.equal(await mark.evaluate(m => m.previousSibling?.textContent), part === 'output' ? '重复\n正文前' : '重复\n核验前')
  if (process.env.MAIL_EVIDENCE) await page.screenshot({ path: join(process.env.MAIL_EVIDENCE, `return-${part}.png`) })
})

for (const width of [1440, 390]) test(`新浏览器从同一封信分别回到交付正文和核验记录的第二处 · ${width}`, { timeout: 25000 }, async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  try {
    db.prepare("UPDATE runs SET output=?, evidence=? WHERE id='report'").run('重复\n正文重复！', '重复\n核验🌿重复。')
  } finally { db.close() }
  const source = { kind: 'evidence', taskId: 1, runId: 'report', excerpt: '重复' }
  const mail = await app.request('/mail', { agentId: 1, question: '两处比较', requestId: 'both', context: { references: [
    { ...source, part: 'output', start: 5 }, { ...source, part: 'evidence', start: 7 },
  ] } })
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: 844 } })
  page.setDefaultTimeout(4000)
  for (const [label, prefix] of [['核验记录', '重复\n核验🌿'], ['交付正文', '重复\n正文']]) {
    await page.goto(`${app.url}/#mail/${mail.id}`)
    await page.locator('.cite-plate').filter({ hasText: label }).click()
    await page.locator('.delivery').waitFor()
    if (process.env.MAIL_EVIDENCE) await page.screenshot({ path: join(process.env.MAIL_EVIDENCE, `${label}-${width}.png`) })
    const mark = page.locator('.delivery mark')
    assert.equal(await mark.textContent(), '重复')
    assert.equal(await mark.evaluate(m => m.previousSibling?.textContent), prefix)
    await page.reload()
    assert.equal(await mark.evaluate(m => m.previousSibling?.textContent), prefix)
  }
})

for (const method of ['键盘', '触屏', '拖放']) test(`混合引用成员、工作、核验和旧信 · ${method}`, { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const { agentId } = await prepare(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  try { db.prepare("UPDATE runs SET evidence=? WHERE id='report'").run('仅作背景\n核验记录 621') } finally { db.close() }
  const before = await app.request('/tasks')
  await app.request('/mail', { agentId: 1, question: '私密前句\n只取这一句\n私密尾句', requestId: 'old' })
  const browser = await chromium.launch({ executablePath: process.env.CHROME, channel: 'chrome' })
  t.after(() => browser.close())
  const phone = method === '触屏'
  const page = await browser.newPage({ viewport: { width: phone ? 390 : 1440, height: 844 }, hasTouch: phone, isMobile: phone })
  page.setDefaultTimeout(5000)
  const press = (el: Locator) => phone ? el.tap() : el.press('Enter')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const editor = page.getByLabel('对话内容', { exact: true })
  await page.goto(`${app.url}/#mail/new/${agentId}`)
  const refs = page.locator('.ref-item')
  const items = [['成员', '方乔'], ['工作', '选择导出格式'], ['核验材料', '|导出|回归|失败|编码|'], ['核验材料', '核验记录 621'], ['旧消息', '只取这一句']]
  for (const [i, [label, value]] of items.entries()) {
    const toggle = page.getByText('引用所见', { exact: true })
    if (!await page.getByLabel('材料来源').isVisible()) await press(toggle)
    await page.getByLabel('材料来源').selectOption({ label })
    if (label === '核验材料') await page.getByLabel('选择原件').selectOption('report')
    if (method === '拖放') await button(value).dragTo(editor)
    else await press(button(value))
    await refs.nth(i).waitFor()
  }
  if (process.env.MAIL_EVIDENCE) await page.screenshot({ path: join(process.env.MAIL_EVIDENCE, `mixed-${method}.png`) })
  await editor.fill('仅供比较')
  await press(button('发送'))
  await page.locator('.mail-answer').waitFor()
  const [mail] = await app.request('/mail')
  assert.deepEqual(mail.context.references.map((r: { kind: string }) => r.kind), ['member', 'work', 'evidence', 'evidence', 'message'])
  const proof = mail.context.references[3]
  assert.deepEqual(proof, { kind: 'evidence', taskId: 1, runId: 'report', part: 'evidence', start: 5, excerpt: '核验记录 621' })
  for (const wrong of [{ part: 'output' }, { taskId: 2 }, { start: 0 }, { part: 'file' }]) {
    await assert.rejects(app.request('/mail', { agentId, requestId: crypto.randomUUID(), question: '错误来源',
      context: { references: [{ ...proof, ...wrong }] } }))
  }
  const input = calls(app.dir)[0].input
  for (const [, value] of items) assert.ok(input.includes(value))
  assert.doesNotMatch(input, /私密前句|私密尾句|样本来源与边界|仅作背景/)
  assert.deepEqual(await app.request('/tasks'), before)
})
