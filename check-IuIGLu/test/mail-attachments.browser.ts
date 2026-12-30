import test from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { launch, prepare } from './fixture.ts'

for (const [width, height] of [[1360, 860], [390, 844], [320, 568]]) {
  test(`对话附件 ${width}：截图粘贴、拖放、选择、预览、移除、发送、重载和仅图片追问`, async t => {
    const app = await launch()
    t.after(app.close)
    const { agentId } = await prepare(app)
    const browser = await chromium.launch({ executablePath: process.env.CHROME })
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: width < 500, locale: 'zh-CN' })
    page.setDefaultTimeout(10000)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(`${app.url}/#mail/new/${agentId}`)
    const area = page.getByLabel('对话内容')
    const send = page.getByRole('button', { name: '发送', exact: true })
    const composer = page.locator('.mail-composer')
    const screenshot = (name: string) => page.screenshot({ path: `.scratch/screens/${width}-${name}.png` })
    async function paste() {
      await area.evaluate(async el => {
        const canvas = document.createElement('canvas')
        canvas.width = 460; canvas.height = 250
        const ctx = canvas.getContext('2d')!
        ctx.fillStyle = '#d9ebff'; ctx.fillRect(0,0,460,250)
        ctx.fillStyle = '#234a7c'; ctx.font = '26px sans-serif'; ctx.fillText('订单看板 · 本周趋势', 30, 52)
        for (let i = 0; i < 7; i++) ctx.fillRect(32 + i * 57, 210, 30, -[50,80,45,72,100,90,125][i])
        const blob = await new Promise<Blob>(resolve => canvas.toBlob(b => resolve(b!)))
        const data = new DataTransfer()
        data.items.add(new File([blob], '截图.png', { type: blob.type }))
        el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }))
      })
    }
    await area.fill('请核对截图和说明')
    await paste()
    await composer.getByRole('button', { name: '预览 截图.png' }).click()
    await page.getByRole('button', { name: '原图' }).click()
    await page.keyboard.press('Escape')
    await area.evaluate(el => {
      const data = new DataTransfer()
      data.items.add(new File(['不应发送'], '移除.txt'))
      el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }))
    })
    await page.getByLabel('移除 移除.txt').click()
    const chooser = page.waitForEvent('filechooser')
    await page.getByRole('button', { name: '添加附件' }).click()
    await (await chooser).setFiles({ name: '说明.md', mimeType: 'text/markdown', buffer: Buffer.from('订单统计：407') })
    assert.equal(await area.inputValue(), '请核对截图和说明')
    assert.equal(await composer.locator('.mail-file').count(), 2)
    const rect = (await send.boundingBox())!
    assert.ok(rect.y + rect.height <= height, JSON.stringify(rect))
    assert.ok(await composer.evaluate(el => el.clientWidth >= el.scrollWidth - 1))
    await screenshot('draft')
    if (width === 390) {
      await page.route('**/api/mail', route => route.request().method() === 'POST' ? route.fulfill({ status: 413 }) : route.continue())
      await send.tap()
      await composer.getByText(/100 MB/).waitFor()
      assert.equal(await composer.locator('.mail-file').count(), 2)
      await page.unroute('**/api/mail')
    }
    await send.click()
    await page.locator('.mail-answer').filter({ hasText: '407' }).waitFor()
    await page.getByLabel('下载 说明.md').waitFor()
    const [sent] = await app.request('/mail')
    await page.goto(app.url + '/#mail/' + sent.id)
    await page.reload()
    await page.getByLabel('下载 说明.md').waitFor()
    assert.equal(await page.locator('.mail-sent-file').count(), 2)
    assert.equal(await page.locator('.mail-sent-file img').evaluate(async (im: HTMLImageElement) => { await im.decode(); return im.naturalWidth }), 460)
    await screenshot('sent')
    await page.getByRole('button', { name: '预览 截图.png' }).click()
    await page.getByLabel('下载原图').waitFor()
    await page.keyboard.press('Escape')
    await paste()
    await send.click()
    await page.locator('.mail-answer').nth(1).waitFor()
    assert.equal(await page.locator('.mail-sent-file').count(), 3)
    assert.equal((await app.request('/mail'))[0].question, '')
    assert.deepEqual(errors, [])
  })
}
