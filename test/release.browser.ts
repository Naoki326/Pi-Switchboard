import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import type { Release } from '../src/model.ts'

test('真实工作台：选择交付上线、补充指令分流、重试和切换恢复（仅模拟 HTTP）', async t => {
  const { outputFiles } = await build({ entryPoints: ['web/app.tsx'], bundle: true, jsx: 'automatic',
    outdir: 'in-memory', loader: { '.webp': 'file' }, write: false })
  const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const entry = 'https://desk.invalid/switchboard/'
  const now = new Date().toISOString()
  const revision = 'ab0123456789'.repeat(3) + 'abcd'
  const agent = { id: 1, name: '开发成员', role: '开发', provider: 'lab', model: 'mock' }
  const run = { id: 'chosen', taskId: 42, agentId: agent.id, executor: agent.name, startedAt: now, endedAt: now,
    access: 'develop', revision, status: 'succeeded', consultants: [], releasable: true, release: undefined as Release | undefined }
  const task = { id: 42, goal: '核对交付版本', projectId: 1, creator: '我', owner: agent.name, ownerAgentId: agent.id,
    createdAt: now, priority: '普通', teamChanges: [{ id: 9, kind: 'transfer', agentId: agent.id, name: agent.name, note: '', createdAt: now }], participantIds: [], reviews: [], consultations: [], board: [],
    runs: [{ ...run, id: 'latest', revision: 'c'.repeat(40), releasable: false }, run] }
  const desk = { tasks: [task], projects: [{ id: 1, name: '工作台', path: '/project' }], agents: [agent], lab: false }
  const posts: { path: string; body: Record<string, string> }[] = []
  const errors: string[] = []
  let offline = false
  let reject = false
  let releaseId = ''
  await context.route('**/*', route => {
    const request = route.request()
    const path = request.url().slice(entry.length)
    if (request.method() === 'POST') {
      posts.push({ path, body: request.postDataJSON() })
      if (path !== 'api/tasks/42/release') return route.abort()
      if (reject) return route.fulfill({ status: 409, body: '暂时无法提交' })
      releaseId = 'release-' + posts.length
      return route.fulfill({ status: 202, json: { releaseId } })
    }
    if (!path) return route.fulfill({ contentType: 'text/html', body: readFileSync('web/index.html') })
    if (path === 'app.js' || path === 'app.css') return route.fulfill({
      contentType: path === 'app.js' ? 'text/javascript' : 'text/css',
      body: outputFiles.find(f => f.path.endsWith(path))!.text,
    })
    if (path === 'api/desk') return offline ? route.abort() : route.fulfill({ json: desk })
    if (path === 'api/mail') return route.fulfill({ json: [] })
    if (path.endsWith('/report')) return route.fulfill({ json: { output: '交付正文', events: [] } })
    return route.abort()
  })
  const page = await context.newPage()
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(6000)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const field = page.getByLabel('补充要求')
  const note = page.getByLabel('黑板内容')
  const status = page.locator('.release-status')
  async function update(state: Release['status'], message: string) {
    run.release = { id: releaseId, status: state, message, revision, updatedAt: now }
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await status.getByText(message, { exact: true }).waitFor()
  }
  await page.goto(entry + '#desk/42/chosen')
  await button('要求补充').click()
  await field.fill('请检查上线前的测试')
  await button('提交补充').waitFor()
  await dialog.getByLabel('执行者').waitFor()
  await button('取消').click()
  await note.fill('未发布的留言')
  await button('上线此版本').click()
  const text = await dialog.innerText()
  for (const part of ['工作 #42', revision.slice(0, 12), 'https://bs.pc/switchboard/', '切换', '不会代你验收', '不调用模型']) {
    assert.ok(text.includes(part), text)
  }
  assert.equal(await dialog.locator('select').count(), 0)
  await button('取消').click()
  assert.equal(posts.length, 0)
  await button('上线此版本').click()
  reject = true
  await button('确认上线').click()
  await dialog.getByText(/暂时无法提交/).waitFor()
  reject = false
  await button('确认上线').dblclick()
  await status.getByText('已提交上线请求').waitFor()
  assert.equal(posts.length, 2)
  assert.ok(posts[0].body.requestId)
  assert.deepEqual(posts[0], { path: 'api/tasks/42/release', body: { runId: run.id, revision, requestId: posts[0].body.requestId } })
  assert.deepEqual(posts[0], posts[1])
  assert.equal(await button('上线此版本').count(), 0)
  await update('queued', '等待空闲')
  await update('checking', '正在隔离验证')
  await page.locator('.release-status + .delivery').waitFor()
  await button('要求补充').click()
  assert.equal(await field.inputValue(), '请检查上线前的测试')
  await field.fill('上线')
  assert.ok(await button('确认上线').isDisabled())
  await button('取消').click()
  await update('failed', '构建失败，请核对交付')
  await button('重试上线此版本').waitFor()

  await page.setViewportSize({ width: 375, height: 812 })
  await button('要求补充').click()
  for (const command of ['直接给我上线啊', '上线', '请上线此版本']) {
    await field.fill(command)
    await dialog.getByText(/将上线版本/).waitFor()
    assert.ok(await button('确认上线').isEnabled())
    assert.equal(await dialog.locator('select').count(), 0)
  }
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
  await button('确认上线').click()
  await status.getByText('已提交上线请求').waitFor()
  assert.equal(posts.length, 3)
  assert.notEqual(posts[2].body.requestId, posts[1].body.requestId)
  assert.deepEqual(posts[2], { path: posts[0].path, body: { runId: run.id, revision, requestId: posts[2].body.requestId } })
  await update('rolled_back', '已恢复原服务')
  await button('重试上线此版本').click()
  const repair = dialog.getByRole('checkbox', { name: /遇到文本冲突，交给开发成员处理/ })
  assert.equal(await repair.isChecked(), false)
  await repair.check()
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
  await button('确认上线').click()
  await status.getByText('已提交上线请求').waitFor()
  assert.notEqual(posts[3].body.requestId, posts[2].body.requestId)
  assert.equal(Number(posts[3].body.repairTransferId), 9)
  await update('switching', '正在切换服务')
  offline = true
  await page.getByText(/工作区未同步/).waitFor()
  assert.equal(await note.inputValue(), '未发布的留言')
  run.release = { ...run.release!, status: 'succeeded', message: '核验完成' }
  offline = false
  await status.getByText('核验完成').waitFor()
  const refresh = status.getByRole('link', { name: /刷新工作台/ })
  assert.equal(await refresh.getAttribute('href'), page.url())
  const [fresh] = await Promise.all([page.waitForEvent('popup'), refresh.click()])
  await fresh.getByLabel('上线状态').getByText('核验完成').waitFor()
  await fresh.close()
  assert.equal(await note.inputValue(), '未发布的留言')
  await button('验收任务').waitFor()
  await button('提出意见').waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

  await page.getByLabel('切换执行记录').selectOption('latest')
  await status.waitFor({ state: 'hidden' })
  await button('要求补充').click()
  await field.fill('直接给我上线啊')
  await dialog.getByText(/此版本不可上线/).waitFor()
  assert.ok(await button('确认上线').isDisabled())
  assert.equal(await button('提交补充').count(), 0)
  await field.fill('先不要上线')
  await button('提交补充').waitFor()
  await button('取消').click()
  Object.assign(task, { archivedAt: now, acceptedAt: now, acceptedRunId: run.id })
  desk.agents = []
  await page.getByLabel('切换执行记录').selectOption(run.id)
  await button('移出归档').waitFor()
  await button('再次上线此版本').click()
  await dialog.getByText(/上次已上线成功/).waitFor()
  assert.ok(await button('确认上线').isEnabled())
  assert.equal(posts.length, 4)
  assert.deepEqual(errors, [])
})
