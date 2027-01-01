import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { chromium, type Locator } from 'playwright-core'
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
  const press = (target: Locator) => phone ? target.tap() : target.click()
  const checkLinks = async () => {
    for (const link of await receipts.getByRole('link').all()) {
      assert.ok(await link.evaluate(el => {
        const box = el.getBoundingClientRect()
        return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
      }), `无需滚动即可点击 ${await link.innerText()}`)
    }
  }
  const { app, result, other, v1, v2 } = await quoteJourney(t, {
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
      await checkLinks()
      assert.match(await receipts.getByRole('listitem').first().innerText(), /顾言.*(失败|中断).*未交付/)
    },
  })
  const original = v1.submission!.versions.document!
  const response = v2.submission!.versions.document!
  assert.notEqual(response.artifactId, original.artifactId)
  assert.equal((await app.request(`/artifacts/${response.artifactId}/versions/${response.versionId}`)).parentVersionId, null)
  const topic = `${app.url}/#mail/${result.id}`
  await page.goto(topic)
  await receipts.waitFor()
  for (const [index, run] of [v2, other].entries()) {
    const links = receipts.getByRole('link', { name: /打开结果/ })
    assert.equal(await links.count(), 2)
    if (!index) await snap('topic')
    await checkLinks()
    assert.match(await receipts.getByRole('listitem').first().innerText(), /顾言.*(失败|中断).*林深.*接手.*已完成/)
    await press(links.nth(index))
    const version = run.submission!.versions.document!
    await page.waitForURL(`${app.url}/#artifacts/${version.artifactId}/${version.versionId}`)
    await page.locator('[data-block]').filter({ hasText: index ? '3666' : '7092' }).first().waitFor()
    await snap(index ? 'exit' : 'v2')
    const reader = page.locator('.version-library')
    assert.doesNotMatch(await reader.innerText(), /原版|原报告/)
    assert.match(await reader.locator('.version-info').innerText(), /正式交付/)
    const source = reader.getByRole('link', { name: /回应原件/ })
    assert.equal(await source.count(), index ? 0 : 1)
    if (!index) assert.equal(await source.getAttribute('href'), `#artifacts/${original.artifactId}/${original.versionId}`)
    await press(page.getByRole('button', { name: '回到原话题' }))
    await page.waitForURL(topic)
    await receipts.waitFor()
    await checkLinks()
    await snap(index ? 'return-exit' : 'return-v2')
  }
  await press(receipts.getByRole('link', { name: /打开结果/ }).first())
  await press(page.getByRole('link', { name: /回应原件/ }))
  await page.waitForURL(`${app.url}/#artifacts/${original.artifactId}/${original.versionId}`)
  await page.locator('[data-block]').filter({ hasText: 'V1 报价' }).first().waitFor()
  await snap('original')
})
