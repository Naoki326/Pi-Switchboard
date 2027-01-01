import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { calls, launch, prepare } from './fixture.ts'

for (const viewport of [{ width: 320, height: 568 }, { width: 1280, height: 800 }]) {
test(`${viewport.width}px 新私聊用 Pi 向导改写草稿，完整显示未发送正文，多次运行命令保留计数且不自动发信`, { timeout: 60000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const other = await app.request('/agents', { name: '青禾', role: '整理报价', provider: 'lab', model: 'scout' })
  const dir = join(app.dir, 'extensions')
  mkdirSync(dir)
  writeFileSync(join(dir, 'live.ts'), String.raw`export default pi => {
    pi.registerCommand('wizard', { handler: async (_, ctx) => {
      const format = await ctx.ui.select('选择格式', ['日报', '周报'])
      const confirmed = await ctx.ui.confirm('确认格式', '使用' + format + '格式？')
      if (!confirmed) return
      const subject = await ctx.ui.input('填写主题')
      const body = await ctx.ui.editor('编辑正文', ctx.ui.getEditorText())
      const review = await ctx.ui.custom((_tui, _theme, _keys, done) => ({
        render: () => ['按 Enter 完成校对'],
        invalidate() {},
        handleInput(key) {
          if (key === '\r') done('已校对')
        },
      }))
      ctx.ui.setEditorText(format + '：' + subject + '（' + review + '）\n' + body)
      ctx.ui.notify('草稿已更新')
    } })
    let count = 0
    pi.registerCommand('count', { handler: async (_, ctx) => {
      ctx.ui.notify('计数 ' + ++count)
    } })
  }`)
  const section = 'extensions'
  const [entry] = await app.request('/capabilities/local', { section })
  const { revision } = await app.request('/capabilities')
  const installed = await app.request('/capabilities', { revision, section, action: 'install', ...entry })
  await app.request('/capabilities', { revision: installed.revision, section, action: 'edit', name: entry.name, enabled: true })

  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport })
  await page.route('**/*', route => new URL(route.request().url()).origin === app.url ? route.continue() : route.abort())
  async function capture(step: string) {
    const dir = process.env.EXTENSION_EVIDENCE
    if (dir) await page.screenshot({ path: join(dir, `extension-${viewport.width}-${step}.png`) })
  }
  page.setDefaultTimeout(10000)
  await page.goto(`${app.url}/#mail/new/${agentId}`)
  const panel = page.getByRole('complementary')
  const shortcuts = panel.getByRole('group', { name: '插件快捷操作' })
  const draft = panel.getByLabel('对话内容')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const run = async (command: string) => {
    await shortcuts.getByRole('button', { name: command, exact: true }).click()
    const field = page.getByLabel('插件命令')
    assert.equal((await field.inputValue()).trim(), command)
    if (command === '/wizard') await field.fill('/wizard 私密参数')
    await button('运行').click()
  }

  await draft.fill('本周进展')
  await run('/wizard')
  await page.getByText('选择格式', { exact: true }).waitFor()
  const select = page.getByRole('dialog', { name: '选择格式' })
  const commandHint = /\/wizard.*草稿.*不会发送消息/
  assert.match(await select.innerText(), commandHint)
  assert.doesNotMatch(await select.innerText(), /私密参数/)
  await capture('select')
  await button('周报').click()
  await page.getByText('确认格式', { exact: true }).waitFor()
  await page.getByText('使用周报格式？', { exact: true }).waitFor()
  await button('取消').waitFor()
  await button('确定').click()
  await page.getByText('填写主题', { exact: true }).waitFor()
  await page.getByRole('textbox', { name: '填写主题', exact: true }).fill('移动端')
  await button('确定').click()
  await page.getByText('编辑正文', { exact: true }).waitFor()
  const editor = page.getByRole('textbox', { name: '编辑正文', exact: true })
  assert.equal(await editor.inputValue(), '本周进展')
  await editor.fill('完成联调\n准备发布')
  await button('确定').click()
  await page.getByText('按 Enter 完成校对').click()
  const terminal = page.getByRole('dialog', { name: 'Pi 插件终端' })
  assert.match(await terminal.innerText(), commandHint)
  assert.match(await terminal.innerText(), /Esc.*插件/)
  assert.ok(await terminal.getByRole('button', { name: '关闭终端' }).isVisible())
  assert.ok(await terminal.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight))
  await capture('terminal')
  if (viewport.width === 320) await button('Enter').click()
  else await page.keyboard.press('Enter')
  await page.getByText('草稿已更新', { exact: true }).waitFor()
  await button('关闭').click()
  const updated = '周报：移动端（已校对）\n完成联调\n准备发布'
  assert.equal(await draft.inputValue(), updated)

  for (const count of [1, 2]) {
    await run('/count')
    await page.getByText(`计数 ${count}`, { exact: true }).waitFor()
    await button('关闭').click()
    assert.equal(await draft.inputValue(), updated)
  }
  assert.deepEqual(await app.request('/mail'), [])
  assert.equal(readFileSync(join(app.dir, 'requests.jsonl'), 'utf8'), '')
  await capture('draft')
  const receipt = panel.getByRole('status').filter({ hasText: /插件.*写入草稿.*尚未发送/ })
  const layout = await draft.evaluate(el => ({ height: el.clientHeight, content: el.scrollHeight }))
  assert.equal(layout.height, layout.content, '三行草稿无需滚动即可读完')
  assert.ok(await receipt.isVisible(), '关闭插件后仍能确认草稿尚未发送')
  assert.equal(await button('插件').innerText(), '插件')
  assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth))

  await page.goto(`${app.url}/#mail/new/${other.id}`)
  await panel.getByRole('link', { name: /青禾/ }).waitFor()
  assert.equal(await draft.inputValue(), '')
  assert.equal(await receipt.count(), 0)
  await page.goto(`${app.url}/#mail/new/${agentId}`)
  await panel.getByRole('link', { name: /北辰/ }).waitFor()
  assert.equal(await draft.inputValue(), updated)
  assert.ok(await receipt.isVisible())

  if (viewport.width === 320) {
    await panel.getByLabel('选择附件').setInputFiles({ name: '周报.txt', mimeType: 'text/plain', buffer: Buffer.from('联调') })
    await button('移除 周报.txt').waitFor()
    await capture('attachment')
    assert.ok(await draft.evaluate(el => el.scrollHeight === el.clientHeight), '添加附件后仍能读完三行草稿')
    assert.ok(await button('发送').evaluate(el => el.getBoundingClientRect().bottom <= innerHeight))
    await draft.fill('改为明天发布')
    assert.equal(await receipt.count(), 0)
    await draft.fill(updated)
    assert.equal(await receipt.count(), 0)
    assert.deepEqual(await app.request('/mail'), [])
    assert.equal(readFileSync(join(app.dir, 'requests.jsonl'), 'utf8'), '')
  } else {
    await button('发送').click()
    await panel.locator('.mail-answer').waitFor()
    assert.equal(await receipt.count(), 0)
    await button('另起话题').click()
    assert.equal(await draft.inputValue(), '')
    assert.equal(await receipt.count(), 0)
    assert.equal((await app.request('/mail')).length, 1)
    const requests = calls(app.dir)
    assert.equal(requests.length, 1)
    assert.ok(requests[0].input.includes(updated))
  }
})
}
