import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

// Intercept the entire app, including polling. No server, database, or build output.
test('两层工作：内部执行逐次查阅，首页只保留原问题和单独验收', { timeout: 25000 }, async t => {
  const bundle = await build({ entryPoints: ['web/app.tsx'], bundle: true, write: false, format: 'esm', jsx: 'automatic',
    loader: { '.webp': 'dataurl' }, outdir: 'memory', define: { 'process.env.NODE_ENV': '"production"' } })
  const html = await readFile('web/index.html', 'utf8')
  const browser = await chromium.launch({ executablePath: process.env.CHROME, timeout: 6000 })
  t.after(() => browser.close())
  const page = await browser.newPage({ serviceWorkers: 'block' })
  page.setDefaultTimeout(3000)
  const errors: string[] = []
  page.on('pageerror', e => { errors.push(e.message); t.diagnostic(e.stack ?? e.message) })
  const at = '2026-05-01T08:00:00Z'
  const task = { id: 1, projectId: 1, goal: '整体工作', owner: '负责人', creator: '我', createdAt: at, cycle: 0,
    priority: '普通', ownerAgentId: null, participantIds: [], consultations: [], teamChanges: [], runs: [], reviews: [], board: [] }
  const run = { id: 'lead', taskId: 2, cycle: 0, executor: '主笔', agentId: 1, startedAt: at, endedAt: at,
    status: 'succeeded', output: '本次结果', consultants: [], cwd: null, parentRunId: null }
  const child = { ...task, id: 2, goal: '分章节', parentTaskId: 1, runs: [run],
    reviews: [{ ...run, id: 'first', parentRunId: 'lead', executor: '检查员' },
      { ...run, id: 'second', parentRunId: 'first', executor: '校对员', assignment: '核对引用' }],
    internal: [{ runId: 'past', sourceTaskId: 5, agent: '原作者', label: '原工单', startedAt: at, status: 'succeeded' },
      ...Array.from({ length: 12 }, (_, i) => ({ runId: 'slot' + i, startedAt: at, agent: '内部作者' + i,
        label: '绘图', status: i ? 'running' : 'succeeded', artifact: !i }))] }
  const desk = { agents: [], lab: true, projects: [{ id: 1, name: '当前项目', path: '/now' }, { id: 2, name: '旧项目', path: '/old' }],
    tasks: [task, child, { ...task, id: 3, goal: '独立把关', parentTaskId: 1, separateAcceptance: true, runs: [{ ...run, taskId: 3, id: 'check' }] },
      { ...task, id: 4, goal: '确认范围', parentTaskId: 1, runs: [{ ...run, taskId: 4, id: 'ask' }],
        board: [{ id: 1, runId: 'ask', createdAt: at, author: '主笔', kind: 'question', text: '保留哪一节？' }] },
      { ...task, id: 5, projectId: 2, goal: '归档原作', internalOf: 2, archivedAt: at, runs: [{ ...run, taskId: 5, id: 'past' }] }] }
  const requests: string[] = []
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname
    requests.push(path)
    if (route.request().method() !== 'GET') errors.push(path)
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: html })
    const file = bundle.outputFiles.find(f => f.path.endsWith(path))
    if (file) return route.fulfill({ contentType: path.endsWith('.css') ? 'text/css' : 'text/javascript', body: file.text })
    if (path === '/api/desk') return route.fulfill({ json: desk })
    if (path === '/api/mail') return route.fulfill({ json: [] })
    if (path.endsWith('/report')) return route.fulfill({ json: { output: `回报来自 ${path.split('/')[3]}`, events: [] } })
    if (path.endsWith('/slot0/artifact')) return route.fulfill({ json: { taskId: 2, runId: 'slot0', digest: 'hash', kind: 'snapshot',
      title: '绘图原稿', assets: [], sections: [{ id: 'intro', title: '引言' }] } })
    if (path.endsWith('/sections/intro')) return route.fulfill({ json: { id: 'intro', blocks: [{ id: 'text', kind: 'text', text: '作品正文' }] } })
    return route.fulfill({ status: 404 })
  })
  await page.goto('http://isolated.invalid/#home')
  await page.getByText('需要我处理 · 2').waitFor()
  await page.locator('.question').getByText('保留哪一节？').waitFor()
  await page.getByText(/单独验收：独立把关/).waitFor()
  assert.doesNotMatch(await page.locator('body').innerText(), /内部作者|旧项目/)
  await page.locator('#families').getByText(/内部执行 · 15 次/).click()
  await page.locator('.task-family').getByText(/内部执行 · 15 次/).first().waitFor()
  await page.locator('.task-relative').filter({ hasText: '分章节' }).click()
  const group = page.locator('.internal-executions')
  await group.locator(':scope > summary').click()
  assert.equal(await page.getByText('新建子任务').count(), 0)
  assert.equal(await group.getByRole('button', { name: /验收/ }).count(), 0)
  assert.ok(!requests.includes('/api/runs/slot0/report'))
  await group.locator('summary').filter({ hasText: '检查员' }).click()
  await group.locator('summary').filter({ hasText: '校对员' }).click()
  await group.getByText('回报来自 second').waitFor()
  await group.locator('summary').filter({ hasText: '内部作者0' }).click()
  await group.getByText('回报来自 slot0').waitFor()
  await group.getByText('查看作品').click()
  await group.getByText('作品正文').waitFor()
  await page.setViewportSize({ width: 375, height: 812 })
  await group.getByText('作品正文').waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await group.locator('summary').filter({ hasText: '原作者' }).click()
  await group.locator('a[href="#desk/5/past"]').click()
  await page.getByText('回报来自 past').waitFor()
  assert.equal(await page.getByRole('button', { name: '验收任务' }).count(), 0)
  await page.getByText(/返回子任务 #2/).click()
  await group.waitFor()
  await page.locator('nav a[href="#desk"]').click()
  const old = page.locator('.project-grid a').filter({ hasText: '旧项目' })
  await page.getByText('仅含历史工单的项目').waitFor()
  assert.equal(await old.isVisible(), false)
  await page.getByText('仅含历史工单的项目').click()
  await old.click()
  await page.getByText('归档原作', { exact: true }).waitFor()
  assert.deepEqual(errors, [])
})
