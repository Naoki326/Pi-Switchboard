import test, { after } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { chromium, type Page } from 'playwright-core'
import type { Desk } from '../src/model.ts'
import { calls, launch } from './fixture.ts'
import { snapshot } from './hall-sample.ts'

const dir = mkdtempSync(join(tmpdir(), 'switchboard-hall-'))
after(() => rmSync(dir, { recursive: true, force: true }))
execFileSync(process.execPath, ['test/build-hall-preview.ts', dir], { timeout: 15000 })
const url = pathToFileURL(dir + '/index.html').href
const agent = (page: Page, name: string) => page.locator('.spot').filter({ hasText: name })
async function point(page: Page, name: string) {
  return agent(page, name).evaluate(el => {
    const button = el.querySelector('button')!
    const { x, y, width, height } = button.getBoundingClientRect()
    const cx = x + width / 2, cy = y + height / 2
    const onScreen = cx > 0 && cx < innerWidth && cy > 0 && cy < innerHeight
    return { x: cx, y: cy, hit: onScreen && button.contains(document.elementFromPoint(cx, cy)),
      frame: el.style.getPropertyValue('--step'), direction: el.dataset.direction, moving: el.dataset.moving }
  })
}

for (const [device, width, height] of [['desktop', 1360, 860], ['phone', 390, 844]] as const) {
  test(`${device} · 离线真实组件：分工、运动中点选、回报、决定、返回及重放`, async t => {
    const browser = await chromium.launch({ executablePath: process.env.CHROME })
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: device === 'phone', locale: 'zh-CN' })
    const errors: string[] = []
    page.on('pageerror', e => errors.push(e.message))
    page.on('request', r => { if (/^https?:/.test(r.url())) errors.push(r.url()) })
    page.setDefaultTimeout(4000)
    const snap = async (name: string) => {
      await page.screenshot({ path: `${dir}/${device}-${name}.png` })
    }
    await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') })
    await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'))
    await page.goto(url)
    await page.locator('.guild-character').first().waitFor()
    const step = (ms: number) => page.clock.runFor(ms)
    const press = (name: string) => page.getByRole('button', { name, exact: true }).click({ force: true })
    const walker = agent(page, '白榆')
    const start = await point(page, '白榆')
    assert.equal(await page.locator('[data-state=idle]').count(), 4)
    await snap('01-start')
    await step(2500)
    await walker.locator('[data-state=working]').waitFor()
    assert.equal(await page.locator('.spot[data-moving=true]').count(), 4)
    await snap('02-depart')
    const positions = []
    for (let i = 0; i < 10; i++) {
      await step(100)
      positions.push(await point(page, '白榆'))
      if (i === (device === 'phone' ? 6 : 9)) await snap('03-walk')
    }
    assert.equal(new Set(positions.map(p => p.frame)).size, 4)
    assert.equal(new Set(positions.map(p => p.y)).size, 10)
    const mid = positions.at(-1)!
    assert.notEqual(mid.x, start.x)
    assert.equal(mid.moving, 'true')
    assert.ok(mid.hit, JSON.stringify(mid))
    if (device === 'phone') await page.touchscreen.tap(mid.x, mid.y)
    else {
      await page.mouse.move(mid.x, mid.y)
      await page.mouse.down()
      await step(500)
      await page.mouse.up()
    }
    const dialog = page.getByRole('dialog', { name: '白榆' })
    await dialog.waitFor()
    assert.equal(await dialog.getByRole('link').first().getAttribute('href'), '#desk/7/example-1')
    assert.equal(await dialog.getByRole('link').last().getAttribute('href'), '#agents/3')
    await snap('05-detail')
    await press('关闭')
    await step(5000)
    assert.equal(await page.locator('.spot[data-moving=true]').count(), 0)
    assert.equal(await walker.getAttribute('data-place'), 'workshop')
    assert.equal(await page.locator('[data-state=waiting]').count(), 1)
    assert.equal(await page.locator('[data-state=working]').count(), 3)
    await snap('04-arrive')
    for (const name of ['星河', '晨雾', '白榆', '霜月']) assert.ok((await point(page, name)).hit, name)
    await press('回报')
    await step(4000)
    assert.equal(await page.locator('[data-state=reported]').count(), 1)
    assert.equal(await page.locator('.hall-letter').count(), 1)
    const flight = await page.locator('.hall-letter').evaluate(el => {
      const animation = el.getAnimations()[0]
      animation.pause()
      return [460, 1150].map(t => {
        animation.currentTime = t
        return { x: el.getBoundingClientRect().x, opacity: Number(getComputedStyle(el).opacity) }
      })
    })
    assert.ok(flight.every(p => p.opacity > 0) && Math.abs(flight[0].x - flight[1].x) > 10)
    await press('待决')
    await step(5000)
    assert.equal(await page.locator('[data-state=decision]').count(), 1)
    assert.equal(await page.locator('.hall-letter').count(), 0)
    await press('收工')
    await step(4000)
    assert.equal(await page.locator('[data-state=idle]').count(), 4)
    // At rest the rug occupant stretches their legs, without changing business state.
    await step(9000)
    assert.equal((await point(page, '星河')).moving, 'true')
    assert.equal(await page.locator('[data-state=idle]').count(), 4)
    await press('重放')
    await step(2500)
    await walker.locator('[data-state=working]').waitFor()
    await step(500)
    const before = await point(page, '白榆')
    await press('休息')
    const after = await point(page, '白榆')
    assert.equal(before.x, after.x)
    assert.equal(before.y, after.y)
    await step(100)
    assert.notEqual((await point(page, '白榆')).direction, before.direction)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.locator('.spot[data-moving=true]').first().waitFor({state:'detached'})
    await step(100)
    await press('分工')
    await step(200)
    assert.equal(await page.locator('.spot[data-moving=true]').count(), 0)
    assert.equal(await page.locator('.guild').evaluate(el => el.getAnimations({ subtree: true }).length), 0)
    assert.deepEqual(errors, [])
  })
}

test('工作台大厅 · 首屏不挡姓名牌，列表刷新不重建移动中的按钮', async t => {
  const app = await launch()
  t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ hasTouch: true, viewport: { width: 320, height: 568 } })
  page.setDefaultTimeout(6000)
  await page.goto(app.url + '/#agents')
  await page.getByText('公会大厅静候入驻').waitFor({ state: 'attached' })
  assert.equal(await page.locator('.guild-character').count(), 0)
  const desk = await app.request('/desk')
  const sample = snapshot(0)
  const data: Desk = { ...desk, ...sample }
  data.agents = [...sample.agents, ...sample.agents.map(a => ({ ...a, id: a.id + 4, name: a.name + '乙' }))]
  // Test-only HTTP snapshots through the same focus/refresh path as /desk polling.
  await page.route('**/api/desk', route => route.fulfill({ json: data }))
  const poll = () => page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await poll()
  const engineer = agent(page, '白榆').first()
  await engineer.waitFor()
  const original = await engineer.locator('button').elementHandle()
  data.tasks = snapshot(1).tasks
  data.tasks[0].workflowStatus = 'approval'
  await poll()
  await engineer.locator('[data-state=working]').waitFor()
  const pressed = await original.boundingBox()
  assert.ok(pressed)
  await page.mouse.move(pressed.x + pressed.width / 2, pressed.y + pressed.height / 2)
  await page.mouse.down()
  data.agents = data.agents.toReversed().map(a => a.id === 3 ? { ...a, name: '新名' } : a)
  await poll()
  await agent(page, '新名').waitFor()
  assert.equal(await original.evaluate(el => el.isConnected && el.textContent?.includes('新名')), true)
  assert.equal(await agent(page, '新名').getAttribute('data-travelling'), 'true')
  assert.equal(await agent(page, '新名').getAttribute('data-paused'), 'true')
  await page.mouse.move(1, 1)
  await page.mouse.up()
  const selected = page.getByRole('region', { name: '新名', exact: true })
  await selected.waitFor()
  await selected.getByRole('button', { name: '关闭', exact: true }).click()
  await selected.waitFor({ state: 'hidden' })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.locator('.spot[data-moving=true]').first().waitFor({ state: 'detached' })
  for (const [width, height] of [[320, 568], [360, 640], [390, 844], [600, 800], [1024, 768]]) {
    await page.setViewportSize({ width, height })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await page.locator('.guild-character').count(), 8)
    await checkCenters(page)
    if (width === 320) {
      assert.ok(await agent(page, '新名').locator('b').evaluate(el => el.scrollWidth <= el.clientWidth))
      await agent(page, '新名').locator('.guild-name').tap()
      await selected.waitFor()
      await selected.getByRole('button', { name: '关闭', exact: true }).tap()
      await selected.waitFor({ state: 'hidden' })
    }
  }
})

test('名录检索、分工返回、咨询草稿与管理往返保留成员，不唤醒模型', async t => {
  const app = await launch()
  t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const sample = snapshot(1)
  const data = { ...await app.request('/desk'), ...sample }
  data.agents.push(...Array.from({ length: 15 }, (_, i) =>
    ({ ...sample.agents[0], name: '驻场' + i, id: i + 10 })))
  for (const width of [320, 1440]) {
    const phone = width === 320
    const page = await browser.newPage({ hasTouch: phone, isMobile: phone, colorScheme: phone ? 'dark' : 'light',
      viewport: { width, height: phone ? 568 : 900 } })
    page.setDefaultTimeout(5000)
    await page.route('**/api/desk', route => route.fulfill({ json: data }))
    await page.goto(app.url + '/#agents')
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const search = page.getByRole('searchbox', { name: '搜索成员' })
    const detail = page.getByRole('region', { name: '白榆', exact: true })
    await button('查看 驻场14 详情').waitFor()
    if (phone) {
      await button('切换竖版全景').tap()
      await page.waitForFunction(() => {
        const box = document.querySelector('.pixel-hall')!.getBoundingClientRect()
        return box.height > box.width
      })
      await button('切换横版全景').tap()
    }
    await page.getByRole('button', { name: /执行.*已回报/ }).click()
    await page.keyboard.press('/')
    await search.pressSequentially('白榆')
    assert.equal(await page.locator('.roster-pick').count(), 1)
    if (phone) await button('查看 白榆 详情').tap()
    else await search.press('Enter')
    await detail.waitFor()
    const round = detail.getByRole('link', { name: /分工执行中.*制作灯塔模型/ })
    await round.click()
    await page.waitForURL('**/#desk/7/example-1')
    await page.getByRole('link', { name: /返回团队.*白榆/ }).click()
    await detail.waitFor()
    await page.waitForFunction(() => document.activeElement?.matches('.member-detail a'))
    await detail.getByRole('button', { name: '单独聊聊' }).click()
    const editor = page.getByPlaceholder('和白榆聊点什么？')
    await editor.fill('未发送的独立草稿')
    await editor.press('Escape')
    await editor.waitFor({ state: 'hidden' })
    await detail.getByRole('button', { name: '单独聊聊' }).click()
    assert.equal(await editor.inputValue(), '未发送的独立草稿')
    await button('收起对话').click()
    await detail.getByText('过往记录').click()
    await detail.getByRole('link', { name: /成员管理/ }).click()
    await page.getByRole('link', { name: /返回团队大厅/ }).click()
    await detail.locator('details[open]').waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    await page.keyboard.press('Escape')
    await detail.waitFor({ state: 'hidden' })
    assert.equal(await search.inputValue(), '白榆')
    assert.equal(await page.locator('.roster-filters [aria-pressed=true]').getAttribute('data-filter'), 'working')
    await page.close()
  }
  assert.deepEqual(calls(app.dir), [])
})

// These crossings used to pass simple start/end assertions: another nameplate
// or a passing member intercepted both the pointer and the name underneath.
async function checkCenters(page: Page) {
  const missed = await page.locator('.spot button, .spot .guild-name').evaluateAll(elements => elements.flatMap(el => {
    const { x, y, width, height } = el.getBoundingClientRect()
    const hit = document.elementFromPoint(x + width / 2, y + height / 2)
    return el.closest('button')?.contains(hit) ? [] : [`${el.textContent} ${el.className} → ${hit?.closest('button')?.textContent}`]
  }))
  assert.deepEqual(missed, [])
}

test('工作台大厅 · 实际回环分工，交叉时仍可点击负责人，回报关联本轮任务', async t => {
  const app = await launch()
  t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  for (const [name, role, model] of [['星河', '统筹', 'lead'], ['晨雾', '独立测试', 'scout'], ['白榆', '设计', 'review']]) {
    await app.request('/agents', { name, role, model, provider: 'lab' })
  }
  const task = await app.request('/tasks', { goal: '比较启动条件' })
  const team = await app.request(`/tasks/${task.id}/team`, { revision: 0, ownerAgentId: 1, participantIds: [2, 3] })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(5000)
  await page.clock.install({ time: new Date(0) })
  await page.clock.pauseAt(new Date(1000))
  await page.goto(app.url + '/#agents')
  await page.locator('.spot [data-state=idle]').nth(2).waitFor()
  const parent = await app.request(`/tasks/${task.id}/runs`, {
    requestId: crypto.randomUUID(), transferId: team.teamChanges[0].id, agentId: 1,
    collaborate: true, autonomous: true, consultantIds: [2, 3],
  })
  const deadline = Date.now() + 6000
  while (true) {
    const desk: Desk = await app.request('/desk')
    if (desk.tasks[0].reviews.some(r => r.agentId === 2 && r.status === 'succeeded')) break
    assert.ok(Date.now() < deadline, '未收到首份回报')
    await new Promise(resolve => setTimeout(resolve, 60))
  }
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await agent(page, '晨雾').locator('[data-state=reported]').waitFor()
  await agent(page, '星河').locator('[data-state=waiting]').waitFor()
  await agent(page, '白榆').locator('[data-state=working]').waitFor()
  await page.clock.runFor(576)
  for (let i = 0; i < 4; i++) {
    await page.clock.runFor(64)
    await checkCenters(page)
    if (i === 1) {
      const leader = await point(page, '星河')
      assert.equal(leader.moving, 'true')
      await page.mouse.click(leader.x, leader.y)
      const dialog = page.getByRole('region', { name: '星河', exact: true })
      await dialog.waitFor()
      await dialog.locator(`a[href="#desk/${task.id}/${parent.id}"]`).first().waitFor()
      await dialog.getByRole('button', { name: '关闭' }).click({ force: true })
    }
  }
  await page.clock.runFor(4000)
  await checkCenters(page)
  assert.equal(await agent(page, '晨雾').locator('.hall-letter').count(), 1)
  assert.equal(await page.locator('.spot[data-moving=true]').count(), 0)
  await app.request(`/runs/${parent.id}/stop`, {})
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.locator('.spot [data-state=idle]').nth(2).waitFor()
  assert.equal(await page.locator('.hall-letter').count(), 0)
})

test('手机大厅 · 分工和待决交叉时，移动名牌不拦截他人身体触摸', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  for (const [width, height] of [[320, 568], [390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, isMobile: true, hasTouch: true })
    page.setDefaultTimeout(4000)
    await page.clock.install({ time: new Date(0) })
    await page.clock.pauseAt(new Date(1000))
    await page.goto(url)
    const press = (name: string) => page.getByRole('button', { name, exact: true }).click({ force: true })
    const tapMember = async (name: string) => {
      await checkCenters(page)
      const p = await point(page, name)
      assert.equal(p.moving, 'true')
      await page.touchscreen.tap(p.x, p.y)
      await page.getByRole('dialog', { name }).waitFor()
      await press('关闭')
    }
    await press('分工')
    await page.clock.runFor(width === 320 ? 1120 : 1140)
    await tapMember('星河')
    await page.clock.runFor(4900)
    await press('回报')
    await page.clock.runFor(5000)
    await press('待决')
    await page.clock.runFor(2250)
    await tapMember('晨雾')
    await page.close()
  }
})
