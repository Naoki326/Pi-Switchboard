import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { launch } from './fixture.ts'

const step = { id: 'check', kind: 'confirm', text: '原步骤' }
const original = { name: '原名称', goal: '原目标', enabled: true }

async function setup(t: test.TestContext) {
  const app = await launch()
  t.after(app.close)
  const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const field = (name: string) => dialog.getByLabel(name, { exact: true })
  return { ...app, page, button, field, dialog }
}

for (const event of [true, false]) {
  const label = event ? '事件' : '工作流'
  const path = event ? '/events' : '/workflows'
  const config = event ? { projectId: null, trigger: { kind: 'webhook', field: 'status', equals: '原值' } } : { steps: [step] }
  test(`${label} 409 后显示合并内容，重存不撤销停用，同字段冲突需明确选择`, async t => {
    const { page, url, request, button, field, dialog } = await setup(t)
    const { id } = await request(path, { ...original, ...config })
    const read = async () => (await request(path))[event ? 'sources' : 'definitions'][0]
    await page.goto(url + '/#capabilities' + path)
    const save = button('保存' + label)
    const name = field(label + '名称')
    async function conflict() {
      const response = page.waitForResponse(r => r.url() === `${url}/api${path}/${id}` && r.request().method() === 'POST')
      await save.click()
      assert.equal((await response).status(), 409)
      const refresh = button('刷新最新配置并保留草稿')
      await refresh.click()
      await refresh.waitFor({ state: 'hidden' })
    }
    await button('编辑').click()
    await name.fill('待放弃')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await button('继续编辑').click()
    assert.equal(await name.inputValue(), '待放弃')
    await button('取消').click()
    await button('编辑').click()
    assert.equal(await name.inputValue(), '原名称')
    await name.fill('甲名称')
    if (event) await field('匹配字段').fill('build.status')
    const remote = event ? { trigger: { kind: 'webhook', field: 'status', equals: '乙值' } } : { steps: [{ ...step, text: '乙步骤' }] }
    await request(`${path}/${id}`, { ...await read(), ...remote, enabled: false, goal: '乙目标' })
    await conflict()
    const visible = [await name.inputValue(), await field('启用' + label).isChecked(),
      await field(event ? '工作目标' : '手动启动的工作目标').inputValue(), await (event ? field('等于') : dialog.getByRole('textbox', { name: '确认事项' })).inputValue()]
    await save.click()
    await dialog.waitFor({ state: 'hidden' })
    const saved = await read()
    const expected = ['甲名称', false, '乙目标', event ? '乙值' : '乙步骤']
    assert.deepEqual([visible, [saved.name, saved.enabled, saved.goal, event ? saved.trigger.equals : saved.steps[0].text]], [expected, expected])
    if (event) assert.equal(saved.trigger.field, 'build.status')
    await page.getByRole('heading', { name: '甲名称' }).waitFor()
    await button('编辑').click()
    await name.fill('甲再改')
    await request(`${path}/${id}`, { ...saved, name: '乙再改' })
    await conflict()
    assert.equal(await name.inputValue(), '甲再改')
    assert.equal(await save.isDisabled(), true)
    assert.match(await dialog.getByRole('alert').innerText(), /乙再改/)
    await page.keyboard.press('Escape')
    await button('继续编辑').click()
    assert.equal(await save.isDisabled(), true)
    await button('采用最新值').click()
    assert.equal(await name.inputValue(), '乙再改')
    await save.click()
    await dialog.waitFor({ state: 'hidden' })
    assert.equal((await read()).name, '乙再改')
  })
}

test('定时任务保留草稿间隔并采用最新开始时间', async t => {
  const { page, url, request, button, field, dialog } = await setup(t)
  const trigger = { kind: 'timer', start: '2099-01-01T00:00:00.000Z', every: 3600 }
  const { id } = await request('/events', { ...original, trigger, projectId: null })
  await page.goto(url + '/#capabilities/events')
  await button('编辑').click()
  await field('重复间隔').fill('2')
  const next = { ...trigger, start: '2099-02-01T00:00:00.123Z' }
  await request(`/events/${id}`, { ...(await request('/events')).sources[0], trigger: next })
  await button('保存事件').click()
  await button('刷新最新配置并保留草稿').click()
  await dialog.getByRole('alert').waitFor({ state: 'hidden' })
  assert.equal(await field('重复间隔').inputValue(), '2')
  await button('保存事件').click()
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual((await request('/events')).sources[0].trigger, { ...next, every: 7200 })
})

test('切到事件再返回工作流仍只看待处理', async t => {
  const { page, url, request, button } = await setup(t)
  const flow = await request('/workflows', { ...original, steps: [step] })
  await request(`/workflows/${flow.id}/start`, { revision: flow.revision, requestId: 'pending' })
  await page.goto(url + '/#capabilities/workflows')
  const pending = button('待处理 1')
  await pending.click()
  await button('事件').click()
  await button('添加事件').waitFor()
  await button('工作流').click()
  await pending.waitFor()
  assert.equal(await pending.getAttribute('aria-pressed'), 'true')
})
