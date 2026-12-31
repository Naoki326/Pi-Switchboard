import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { chromium, type Locator } from 'playwright-core'
import { contentDigest } from '../src/artifacts/store.ts'
import { seed } from './artifact-fixture.ts'
import { calls, launch } from './fixture.ts'

const anchor = { runId: 'report', sectionId: 'last', blockId: 'rule' }

async function ask(t: TestContext, width: number, failFirst = false) {
  const app = await launch(undefined, { async beforeReply() {
    if (failFirst) {
      failFirst = false
      throw Error('模拟首封追问失败')
    }
  } })
  t.after(app.close)
  await seed(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const manifest = JSON.stringify({ formatVersion: 1, title: '交付说明', assets: [], sections: [
    { id: 'first', title: '首段', blocks: [{ id: 'intro', kind: 'text', text: '开头不作依据' }] },
    { id: 'last', title: '末段', blocks: [{ id: 'rule', kind: 'text', text: '末段保留原句' }] },
  ] })
  db.prepare(`INSERT INTO artifacts SELECT id,taskId,cycle,executor,NULL,revision,?,? FROM runs WHERE id='report'`)
    .run(manifest, contentDigest(manifest))
  const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const phone = width <= 390
  const page = await browser.newPage({ viewport: { width, height: width === 320 ? 568 : phone ? 844 : 960 }, hasTouch: phone })
  page.setDefaultTimeout(6000)
  const press = (control: Locator) => phone ? control.tap() : control.click()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const reader = page.getByRole('dialog', { name: '成果阅览器' })
  await page.goto(app.url + '/#desk/1/report')
  await press(button('打开阅览器'))
  await press(reader.locator('[data-block=rule] button'))
  await press(button('追问这份成果'))
  await page.getByLabel('追问内容').fill('请解释所选依据')
  await press(button('发送追问'))
  await reader.waitFor({ state: 'hidden' })
  return { app, page, reader, press, button }
}

for (const width of [1440, 390, 320]) {
  test(`首封追问失败后重发仍引用末段 · ${width}px`, async t => {
    const { app, page, press, button } = await ask(t, width, true)
    await page.getByText(/可编辑原问题后重新发送/).waitFor()
    assert.equal(await page.getByLabel('追问内容').inputValue(), '请解释所选依据')
    const receipt = page.waitForResponse('**/api/tasks/1/inquiry')
    await press(button('发送追问'))
    const response = await receipt
    assert.ok(response.ok())
    await page.locator('.mail-answer').waitFor()
    const [sent, failed] = await app.request('/mail')
    assert.equal(failed.status, 'failed')
    assert.deepEqual(failed.anchor, anchor)
    assert.equal(sent.id, (await response.json()).id)
    assert.equal(sent.replyTo, null)
    assert.deepEqual(response.request().postDataJSON().anchor, anchor)
    assert.deepEqual(sent.anchor, anchor)
    const input = calls(app.dir).at(-1)!.input
    assert.match(input, /末段保留原句/)
    assert.doesNotMatch(input, /开头不作依据/)
  })

  test(`侧栏关闭阅览器后再次点击同一引用仍回到末段 · ${width}px`, async t => {
    const { page, reader, press, button } = await ask(t, width)
    await page.locator('.mail-answer').waitFor()
    const link = page.getByRole('link', { name: '回到所读片段' })
    const href = await link.getAttribute('href')
    const target = reader.locator('[data-block=rule][data-located]')
    await press(link)
    await target.waitFor()
    await press(button('关闭阅览器'))
    await reader.waitFor({ state: 'hidden' })
    if (width <= 390) await press(button('回到原话题'))
    else await page.waitForResponse('**/api/mail')
    assert.equal(new URL(page.url()).hash, href)
    assert.equal(await link.getAttribute('href'), href)
    await press(link)
    await target.waitFor()
    assert.match(await target.innerText(), /末段保留原句/)
    assert.equal(await reader.getByLabel('正在阅读的版本').inputValue(), 'report')
    await page.goBack()
    await reader.waitFor({ state: 'hidden' })
    await page.goForward()
    await target.waitFor()
  })
}
