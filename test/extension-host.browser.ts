import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { calls, launch, prepare } from './fixture.ts'

test('手机私聊只显示当前话题的插件入口，命令不发送输入框正文', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const dir = join(app.dir, 'extensions')
  mkdirSync(dir)
  writeFileSync(join(dir, 'tag.ts'), `export default pi => {
    pi.on('session_start', (_, ctx) => ctx.ui.setStatus('tag', ctx.sessionManager.getEntries().findLast(e => e.customType === 'tag')?.data))
    pi.registerCommand('tag', { handler: async (args, ctx) => {
      pi.appendEntry('tag', args)
      ctx.ui.setStatus('tag', args)
      ctx.ui.notify('已设置')
    } })
  }`)
  const section = 'extensions'
  const [entry] = await app.request('/capabilities/local', { section })
  const { revision } = await app.request('/capabilities')
  const installed = await app.request('/capabilities', { revision, section, action: 'install', ...entry })
  await app.request('/capabilities', { revision: installed.revision, section, action: 'edit', name: entry.name, enabled: true })
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 320, height: 568 } })
  page.setDefaultTimeout(10000)
  await page.goto(`${app.url}/#mail/new/${agentId}`)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const panel = page.getByRole('complementary')
  const plugins = panel.getByRole('button', { name: '插件', exact: true })
  await page.getByLabel('对话内容').fill('你好')
  await plugins.click()
  await button('/tag').click()
  await page.getByLabel('插件命令').fill('/tag 私聊标记')
  await button('运行').click()
  await page.getByText('已设置', { exact: true }).waitFor()
  assert.ok(await page.getByRole('dialog').evaluate(el => el.scrollWidth <= el.clientWidth))
  await button('关闭').click()
  assert.equal(await page.getByLabel('对话内容').inputValue(), '你好')
  assert.deepEqual(calls(app.dir), [])
  await button('发送').click()
  await panel.locator('.mail-answer').waitFor()
  assert.equal(await plugins.count(), 1)
  await panel.getByText('私聊标记', { exact: true }).waitFor()
  await button('另起话题').click()
  await page.getByLabel('对话内容').waitFor()
  assert.equal(await plugins.count(), 1)
  assert.equal(await panel.getByText('私聊标记', { exact: true }).count(), 0)
})
