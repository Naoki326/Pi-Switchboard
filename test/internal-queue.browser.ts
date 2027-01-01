import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import test from 'node:test'
import { chromium } from 'playwright-core'
import type { Task } from '../src/model.ts'
import { calls, launch, prepare, temporaryRoot } from './fixture.ts'

for (const width of [1360, 390]) test(`内部执行按实际等待原因排队，资源释放后仍回到原子任务 · ${width}`, { timeout: 40000 }, async t => {
  const dir = temporaryRoot('sb-internal-queue-')
  const gate = Promise.withResolvers<void>()
  const app = await launch(dir, {
    preload: new URL('data:text/javascript,process.env.SWITCHBOARD_SLOTS="2";process.env.SWITCHBOARD_MODEL_LIMIT="1"'),
    beforeReply: () => gate.promise,
  })
  t.after(async () => {
    gate.resolve()
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { request } = app
  const { projectId, agentId } = await prepare(app)
  const { id: parent } = await request('/tasks', { projectId, goal: '制作预告片' })
  const { id: child } = await request(`/tasks/${parent}/children`, { goal: '复核片尾镜头' })
  const exclusive = ['渲染台甲']
  await request(`/tasks/${parent}/runs`, { agentId, requestId: 'hold', exclusive })
  await t.waitFor(() => assert.equal(calls(dir).length, 1))
  const url = `/tasks/${child}/internal-runs`
  const start = (label: string, exclusive?: string[]) => request(url, { label, instruction: label, agentId, files: {}, requestId: label, exclusive })
  const device = await start('渲染定帧', exclusive)
  const held = await request(`/runs/${device.runId}/internal`)
  const model = await start('校对字幕')
  await t.waitFor(async () => assert.equal((await request(`/usage/run/${model.runId}`)).requests[0]?.state, 'waiting'))
  const station = await start('核对时长')
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: 844 } })
  page.setDefaultTimeout(8000)
  await page.goto(`${app.url}/#desk/${child}`)
  const group = page.locator('.internal-executions')
  await group.locator(':scope > summary').click()
  await group.scrollIntoViewIfNeeded()
  async function capture(state: string) {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (!process.env.SB_EVIDENCE) return
    mkdirSync(process.env.SB_EVIDENCE, { recursive: true })
    await page.screenshot({ path: `${process.env.SB_EVIDENCE}/internal-${state}-${width}.png` })
  }
  await capture('queue')
  const text = await group.innerText()
  assert.match(text, /内部执行 · 3 次 · 3 排队中/)
  assert.doesNotMatch(text, /执行中/)
  assert.match(await page.locator('body').innerText(), /负责人：我 · 内部执行排队中/)
  assert.match(text, /渲染定帧.*排队中.*独占资源.*渲染台甲/)
  assert.match(text, /校对字幕.*排队中.*等待模型来源/)
  assert.match(text, /核对时长.*排队中.*等待空闲工位/)
  assert.equal(calls(dir).length, 1)
  assert.equal(held.slot.queued, true)
  assert.ok(held.slot.busy < held.slot.limit)
  const [render, subtitles, duration] = await request(url)
  assert.equal(render.runId, device.runId)
  assert.equal(render.slot.queued, true)
  assert.equal(subtitles.runId, model.runId)
  assert.equal(subtitles.modelQueued, true)
  assert.equal(duration.runId, station.runId)
  assert.equal(duration.slot.queued, true)
  assert.equal(duration.slot.busy, duration.slot.limit)
  assert.ok([render, subtitles, duration].every(item => item.status === 'running' && item.taskId === child))
  gate.resolve()
  await group.getByText(/3 已回报/).waitFor({ timeout: 20000 })
  assert.doesNotMatch(await group.innerText(), /排队中|等待/)
  assert.doesNotMatch(await page.locator('body').innerText(), /内部执行排队中/)
  await capture('done')
  const task: Task = (await request('/tasks')).find((item: Task) => item.id === child)
  assert.equal(task.parentTaskId, parent)
  assert.equal(task.runs.length, 0)
  assert.deepEqual(task.internal?.map(item => item.runId).sort(), [device.runId, model.runId, station.runId].sort())
})
