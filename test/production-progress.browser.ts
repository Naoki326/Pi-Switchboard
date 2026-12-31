import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import type { RunSummary } from '../src/model.ts'

test('工作现场随工作台轮询出队；退避可停止自动接续，仍可手动核对并继续', async t => {
  const { outputFiles } = await build({ entryPoints: ['web/app.tsx'], bundle: true, jsx: 'automatic',
    outdir: 'in-memory', loader: { '.webp': 'file' }, write: false })
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 360, height: 800 }, timezoneId: 'UTC' })
  page.setDefaultTimeout(6000)
  const start = '2026-07-10T12:34:56Z'
  const agent = { id: 1, name: '青禾', role: '开发', provider: 'lab', model: 'mock' }
  const run: Partial<RunSummary> = { id: 'attempt', taskId: 1, executor: agent.name, agentId: 1, cycle: 0, startedAt: start,
    status: 'running', promptDeliveryState: 'received', cwd: null, consultants: [],
    slot: { queued: true, position: 3, busy: 2, limit: 2, lastProgressAt: start } }
  const task = { id: 1, goal: '验证交付', projectId: null, cycle: 0, acceptances: [], creator: '我', owner: '我', ownerAgentId: null,
    createdAt: start, priority: '普通', teamChanges: [], participantIds: [], reviews: [], consultations: [], board: [], runs: [run] }
  const desk = { tasks: [task], projects: [], agents: [agent] }
  const posts: [string, unknown][] = []
  let reports = 0
  let polls = 0
  await page.route('**/*', route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.method() === 'POST') {
      posts.push([path, request.postDataJSON()])
      if (path.endsWith('/stop')) run.supervision = { state: 'blocked', detail: '已停止自动接续' }
      return route.fulfill({ json: { id: run.id } })
    }
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: readFileSync('web/index.html') })
    if (path === '/app.js' || path === '/app.css') return route.fulfill({
      contentType: path.endsWith('js') ? 'text/javascript' : 'text/css', body: outputFiles.find(f => f.path.endsWith(path))!.text,
    })
    if (path === '/api/desk') {
      polls++
      return route.fulfill({ json: desk })
    }
    if (path === '/api/mail') return route.fulfill({ json: [] })
    if (path.endsWith('/report')) {
      reports++
      return route.fulfill({ json: { output: '', events: [] } })
    }
    return route.abort()
  })
  await page.goto('https://desk.invalid/#desk/1')
  const progress = page.getByLabel('当前推进')
  assert.match(await progress.innerText(), /青禾 排队中.*第 3 位.*工位占用 2\/2.*最近活动.*12:34:56/)
  assert.doesNotMatch(await page.locator('.workspace').innerText(), /正在执行|正在调查|调查中|已收齐|%/)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  run.slot!.position = 1
  await progress.filter({ hasText: '第 1 位' }).waitFor()
  assert.equal(reports, 0)
  run.slot = { queued: false, busy: 1, limit: 2, lastProgressAt: '2026-07-10T13:45:00Z' }
  await progress.filter({ hasText: /正在执行.*1\/2.*13:45:00/ }).waitFor()
  await page.getByText('要求已接收，正在执行').waitFor()
  assert.doesNotMatch(await progress.innerText(), /排队/)
  Object.assign(run, { status: 'interrupted', endedAt: start, slot: undefined, error: '故障原文', lastActivity: '工具原文',
    supervision: { state: 'retry', detail: '连接中断', dueAt: '2026-07-10T14:00:00Z' } })
  await progress.filter({ hasText: /自动重试.*连接中断.*14:00:00/ }).waitFor()
  assert.ok(polls >= 4 && polls <= 6, `工作台请求 ${polls}`)
  assert.ok(reports >= 1 && reports <= 4, `报告请求 ${reports}`)
  assert.doesNotMatch(await page.locator('.workspace').innerText(), /没有自动重试|故障原文|工具原文|尚未安排/)
  const manual = page.getByRole('button', { name: '核对并继续', exact: true })
  await manual.waitFor()
  await page.getByRole('button', { name: '停止自动接续', exact: true }).click()
  await progress.filter({ hasText: '已停止自动接续' }).waitFor()
  assert.deepEqual(posts, [['/api/runs/attempt/stop', {}]])
  await Promise.all([page.waitForResponse('**/runs/attempt/retry'), manual.click()])
  assert.deepEqual(posts[1], ['/api/runs/attempt/retry', { requestId: 'continue:attempt' }])
})
