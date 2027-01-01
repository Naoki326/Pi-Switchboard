import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { correction, quoteJourney } from './quote-journey.ts'

for (const width of [1440, 390]) test(`原话题选段复算，换人后分别打开两份报告 · ${width}`, { timeout: 90000 }, async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME, channel: 'chrome' })
  t.after(() => browser.close())
  const phone = width === 390
  const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 960 }, hasTouch: phone, isMobile: phone })
  page.setDefaultTimeout(7000)
  const snap = async (name: string) => {
    if (process.env.MAIL_EVIDENCE) await page.screenshot({ path: join(process.env.MAIL_EVIDENCE, `${width}-${name}.png`) })
  }
  const receipts = page.locator('.mail-turn').last().getByRole('list', { name: '处置回执' })
  const { app, result, other, v2 } = await quoteJourney(t, {
    async send(app, replyTo, path, excerpt) {
      await page.goto(`${app.url}/#mail/${replyTo}`)
      await page.locator(`.mail-answer[data-mail-id="${replyTo}"]`).waitFor()
      await page.goto(`${app.url}/${path}`)
      await page.locator('[data-block]').first().evaluate((el, phrase) => {
        const node = el.firstChild!
        const start = node.textContent!.indexOf(phrase)
        window.getSelection()!.setBaseAndExtent(node, start, node, start + phrase.length)
      }, excerpt)
      await page.getByRole('button', { name: '带入私聊', exact: true }).click()
      await page.locator('.mail-composer .ref-item').waitFor()
      await page.getByLabel('对话内容', { exact: true }).fill(correction)
      const sent = page.waitForRequest(r => r.url().endsWith('/api/mail') && r.method() === 'POST')
      await page.getByRole('button', { name: '发送', exact: true }).click()
      const body = (await sent).postDataJSON()
      assert.equal(body.replyTo, replyTo)
      assert.equal(body.context.references[0].excerpt, excerpt)
      return body
    },
    async interrupted(app, id) {
      await page.goto(`${app.url}/#mail/${id}`)
      await receipts.getByText(/中断|失败/).first().waitFor()
      await snap('interrupted')
    },
  })
  const topic = `${app.url}/#mail/${result.id}`
  for (const [index, run] of [v2, other].entries()) {
    await page.goto(topic)
    await receipts.waitFor()
    const links = receipts.getByRole('link', { name: /打开结果/ })
    assert.equal(await links.count(), 2)
    if (!index) await snap('topic')
    const link = links.nth(index)
    if (phone) await link.tap()
    else await link.press('Enter')
    const version = run.submission!.versions.document!
    await page.waitForURL(`${app.url}/#artifacts/${version.artifactId}/${version.versionId}`)
    await page.locator('[data-block]').filter({ hasText: index ? '3666' : '7092' }).first().waitFor()
    await snap(index ? 'exit' : 'v2')
  }
})
