import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { chromium, type Locator } from 'playwright-core'
import { launch, prepare } from './fixture.ts'

test('手机私聊直接切换插件选项和执行快捷操作，不投递草稿，发送后只保留在原话题', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const task = await app.request('/tasks', { agentId, goal: '核对工作选项' })
  const dir = join(app.dir, 'extensions')
  mkdirSync(dir)
  writeFileSync(join(dir, 'controls.ts'), `export default pi => {
    pi.registerFlag('compact-mode', { type: 'boolean', default: false, description: '紧凑模式' })
    pi.registerShortcut('ctrl+alt+k', { description: '记录当前模式', handler: ctx => {
      pi.appendEntry('demo.shortcut', pi.getFlag('compact-mode'))
      ctx.ui.notify('已记录当前模式')
    } })
    pi.on('before_provider_request', (event, ctx) => ({ ...event.payload, controls: {
      compact: pi.getFlag('compact-mode'),
      recorded: ctx.sessionManager.getEntries().filter(e => e.customType === 'demo.shortcut').map(e => e.data),
    } }))
  }`)
  const section = 'extensions'
  const [entry] = await app.request('/capabilities/local', { section })
  const { revision } = await app.request('/capabilities')
  const installed = await app.request('/capabilities', { revision, section, action: 'install', ...entry })
  await app.request('/capabilities', { revision: installed.revision, section, action: 'edit', name: entry.name, enabled: true })
  const requests = () => readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').split('\n').filter(Boolean)
    .map(line => JSON.parse(line).controls)

  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 320, height: 568 } })
  page.setDefaultTimeout(10000)
  const panel = page.getByRole('complementary')
  const compact = (scope: Locator, pressed: boolean) =>
    scope.locator(`button[aria-label="--compact-mode"][aria-pressed="${pressed}"]:enabled`)
  const shortcut = panel.locator('button[aria-label="ctrl+alt+k"]')
  const draft = panel.getByLabel('对话内容')
  await page.goto(`${app.url}/#mail/new/${agentId}`)
  for (const control of [compact(panel, false), shortcut]) {
    await control.waitFor()
    assert.ok(await control.evaluate(el => {
      const rect = el.getBoundingClientRect()
      return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight
    }), String(control))
  }
  await draft.fill('你好')
  await compact(panel, false).click()
  await compact(panel, true).waitFor()
  await shortcut.click()
  await page.getByText('已记录当前模式').waitFor()
  assert.equal(await page.getByRole('dialog').count(), 0)
  assert.equal(await draft.inputValue(), '你好')
  assert.deepEqual(await app.request('/mail'), [])
  assert.deepEqual(requests(), [])

  await panel.getByRole('button', { name: '发送', exact: true }).click()
  await panel.locator('.mail-answer').waitFor()
  await compact(panel, true).waitFor()
  assert.deepEqual(requests(), [{ compact: true, recorded: [true] }])
  await panel.getByRole('button', { name: '另起话题' }).click()
  await page.waitForURL('**/#mail/new/' + agentId)
  assert.equal(await draft.inputValue(), '')
  await compact(panel, false).waitFor()

  await page.goto(`${app.url}/#desk/${task.id}`)
  const work = page.getByRole('main')
  await compact(work, false).click()
  await compact(work, true).waitFor()
  await page.reload()
  await compact(work, true).waitFor()
  assert.equal((await app.request('/mail')).length, 1)
  assert.equal(requests().length, 1)
})
