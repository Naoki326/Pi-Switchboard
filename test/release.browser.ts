import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import type { Release } from '../src/model.ts'

test('真实工作台：选择交付上线、补充指令分流、切换恢复和独立重试 Git（仅模拟 HTTP）', async t => {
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
    access: 'develop', cwd: '/project', cycle: 0, revision, status: 'succeeded', consultants: [], releasable: true, release: undefined as Release | undefined }
  const task = { id: 42, goal: '核对交付版本', projectId: 1, cycle: 0, acceptances: [], creator: '我', owner: agent.name, ownerAgentId: agent.id,
    createdAt: now, priority: '普通', teamChanges: [{ id: 9, kind: 'transfer', agentId: agent.id, name: agent.name, note: '', createdAt: now }], participantIds: [], reviews: [], consultations: [], board: [],
    runs: [{ ...run, id: 'latest', revision: 'c'.repeat(40), releasable: false }, run] }
  const desk = { tasks: [task], projects: [{ id: 1, name: '工作台', path: '/project' }], agents: [agent], lab: false }
  const posts: { path: string; body: Record<string, string | number> }[] = []
  const errors: string[] = []
  let offline = false
  let reject = false
  let releaseId = ''
  await context.route('**/*', route => {
    const request = route.request()
    const path = request.url().slice(entry.length)
    if (request.method() === 'POST') {
      posts.push({ path, body: request.postDataJSON() })
      if (path === `api/releases/${releaseId}/retry-git` && run.release?.git) {
        if (reject) return route.fulfill({ status: 409, body: '暂时无法重试 Git' })
        run.release.git.state = 'running'
        run.release.git.message = '正在重试'
        return route.fulfill({ status: 202, json: { releaseId } })
      }
      if (path !== 'api/tasks/42/release' && path !== 'api/tasks/42/rollback') return route.abort()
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
  const gitStatus = page.getByRole('region', { name: 'Git 交付与推送' })
  const issue = dialog.getByLabel(/GitHub Issue 编号/)
  const tag = dialog.getByLabel(/新版本标签/)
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
  assert.equal(await issue.count() + await tag.count(), 0)
  assert.equal(await gitStatus.count(), 0)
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
  assert.deepEqual(posts[0], { path: 'api/tasks/42/release', body: { runId: run.id, revision, expectedId:null, requestId: posts[0].body.requestId } })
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
    await dialog.getByText(/待合并交付/).waitFor()
    assert.ok(await button('确认上线').isEnabled())
    assert.equal(await dialog.locator('select').count(), 0)
  }
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
  await button('确认上线').click()
  await status.getByText('已提交上线请求').waitFor()
  assert.equal(posts.length, 3)
  assert.notEqual(posts[2].body.requestId, posts[1].body.requestId)
  assert.deepEqual(posts[2], { path: posts[0].path, body: { runId: run.id, revision, expectedId:null, requestId: posts[2].body.requestId } })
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

  // 只给所选执行配置 Git；交付提交、版本树和正式集成提交是三个不同的标识。
  const deliveryCommit = 'd'.repeat(40)
  const gitTarget = { steward: '周序', repo: 'team/' + 'project'.repeat(7), branch: 'main' }
  Object.assign(run, { deliveryCommit, gitTarget })
  await page.setViewportSize({ width: 320, height: 568 })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await gitStatus.getByText(deliveryCommit).waitFor()
  assert.match(await gitStatus.innerText(), /交付提交（独立私有 Git）/)
  for (const name of ['验收任务', '提出意见', '要求补充', '重新合并此交付']) {
    assert.ok(await button(name).isEnabled(), name)
  }
  await button('重新合并此交付').click()
  for (const part of ['周序', gitTarget.repo, 'main', '自动推送', '公开评论', '不关单', '公开打 Tag', 'GitHub Release', '源码 zip', '不发布到 npm']) {
    assert.ok((await dialog.innerText()).includes(part), part)
  }
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
  await issue.fill('72')
  await tag.fill('v1.2.3')
  await tag.press('Enter')
  await button('取消').click()
  assert.equal(posts.length, 4)
  await button('重新合并此交付').click()
  assert.equal(await issue.inputValue(), '')
  assert.equal(await tag.inputValue(), '')
  await button('确认上线').click()
  await status.getByText('已提交上线请求').waitFor()
  assert.deepEqual(posts[4].body, { runId: run.id, revision, expectedId:null, requestId: posts[4].body.requestId })
  await update('failed', '验证未通过')
  await button('要求补充').click()
  await field.fill('上线')
  await issue.fill('72')
  await tag.fill('v1.2')
  await button('确认上线').click()
  assert.equal(posts.length, 5)
  await tag.fill('v1.2.3')
  await button('确认上线').click()
  await status.getByText('已提交上线请求').waitFor()
  assert.deepEqual(posts[5], { path: posts[0].path, body: { runId: run.id, revision, expectedId:null, requestId: posts[5].body.requestId, issue: 72, tag: 'v1.2.3' } })
  await update('succeeded', '正式入口已核验')
  const git = { ...gitTarget, commit: 'f'.repeat(40), base: 'b'.repeat(40), issue: 72, tag: 'v1.2.3' }
  async function gitUpdate(state: NonNullable<Release['git']>['state'], pushed: boolean, message: string) {
    run.release!.git = { ...git, state, pushed, message }
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await gitStatus.getByText(message, { exact: true }).waitFor()
    assert.match(await status.innerText(), /上线成功/)
    assert.equal(await button('重试 Git 后续操作').count(), state === 'failed' ? 1 : 0)
    assert.ok(await gitStatus.getByText(pushed ? '已推送' : '未推送', { exact: true }).isVisible())
  }
  // 历史记录以实际远端为准，而不是下一次上线的配置。
  Object.assign(run, { gitTarget: { ...gitTarget, branch: 'next' } })
  await gitUpdate('pending', false, '等待推送')
  for (const part of [deliveryCommit, '正式集成 SHA', git.commit, '周序', git.repo, 'main', 'Issue #72', 'v1.2.3']) {
    assert.ok((await gitStatus.innerText()).includes(part), part)
  }
  await gitUpdate('failed', false, '推送失败')
  const retry = button('重试 Git 后续操作')
  const retryPost = { path: `api/releases/${releaseId}/retry-git`, body: {} }
  reject = true
  await retry.click()
  await gitStatus.getByRole('alert').filter({ hasText: '暂时无法重试 Git' }).waitFor()
  reject = false
  await retry.click()
  await gitStatus.getByText('正在重试').waitFor()
  assert.equal(await retry.count(), 0)
  await gitUpdate('failed', true, '工单已评论，发包失败')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await retry.click()
  await gitStatus.getByText('正在重试').waitFor()
  await gitUpdate('pushed', true, '已发布 GitHub Release v1.2.3')
  assert.deepEqual(posts.slice(6), [retryPost, retryPost, retryPost])

  await t.test('桌面与手机从原交付链接选择具体上线记录，服务版本、Git 和候选不串版', async () => {
    const earlier = { version: '1'.repeat(64), releaseId: 'first', taskId: 42, switchedAt: '2026-02-01T01:00:00Z' }
    const live = { version: '2'.repeat(64), releaseId: 'other', taskId: 17, switchedAt: now }
    const first = { ...run.release!, id: 'first', message: '首次交付已上线', service: earlier, relation: 'older', affectedTasks: [17],
      git: { ...run.release!.git!, commit: 'e'.repeat(40), state: 'failed', pushed: false, message: '未能推送首次提交' } }
    const legacy = { ...run.release!, id: 'legacy', git: undefined, message: '旧回执', relation: 'unknown' }
    const current = { ...run.release!, service: { ...live, releaseId, taskId: 42 }, relation: 'current' }
    Object.assign(run, { release: current, releases: [current,first,legacy], runningService: live })
    for (const width of [1280,320]) {
      await page.setViewportSize({ width, height: 800 })
      await page.reload()
      const choices = page.getByLabel('选择上线记录')
      await choices.selectOption('first')
      await status.getByText('首次交付已上线').waitFor()
      assert.ok(await status.getByText('历史旧版', { exact: true }).isVisible())
      assert.match(await status.innerText(),/工作 #17/)
      assert.match(await gitStatus.innerText(),/未能推送首次提交/)
      await button('要求补充').click()
      await field.fill('上线')
      assert.ok(await button('确认上线').isEnabled())
      assert.match(await dialog.innerText(),/合并到当前源码/)
      assert.equal(await button('确认回退服务').count(),0)
      await field.fill('')
      await button('取消').click()
      await button('回退服务').click()
      for (const part of ['222222222222','111111111111','工作 #17','不推送']) assert.ok((await dialog.innerText()).includes(part),part)
      assert.equal(await issue.count() + await tag.count(),0)
      Object.assign(run,{ runningService: { ...live, releaseId:'changed' } })
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await dialog.getByText(/已变化/).waitFor()
      assert.ok(await button('确认回退服务').isDisabled())
      await button('取消').click()
      Object.assign(run,{ runningService:live })
      assert.equal(await button('重新合并此交付').count(),0)
      await choices.selectOption('')
      assert.equal(await gitStatus.getByText(first.git.commit).count(),0)
      await button('重新合并此交付').click()
      assert.match(await dialog.innerText(),/待合并交付/)
      assert.match(await dialog.innerText(),/不恢复历史服务版本/)
      await button('取消').click()
      await choices.selectOption('legacy')
      assert.ok(await status.getByText('版本关系待核实', { exact: true }).isVisible())
      assert.equal(await gitStatus.getByText(first.git.commit).count(),0)
      assert.equal(await button('回退服务').count() + await button('重新合并此交付').count(),0)
      await choices.selectOption(releaseId)
      assert.ok(await button('当前运行中').isDisabled())
      assert.ok(await status.getByText('当前运行中', { exact: true }).isVisible())
      assert.match(await gitStatus.innerText(),/已发布 GitHub Release/)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      assert.equal(posts.length,9)
      await choices.selectOption('')
    }
    Object.assign(run,{ release: { ...current, relation: undefined, service: undefined }, releases: undefined, runningService: undefined })
  })

  await page.getByLabel('切换执行记录').selectOption('latest')
  await gitStatus.waitFor({ state: 'hidden' })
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
  await button('重新合并此交付').click()
  await dialog.getByText(/上次已上线成功/).waitFor()
  assert.ok(await button('确认上线').isEnabled())
  assert.equal(await issue.inputValue(), '')
  assert.equal(await tag.inputValue(), '')
  assert.equal(posts.length, 9)
  // 每个选项单独填写时，另一个字段必须缺省；编辑后不能复用旧请求号。
  reject = true
  await issue.fill('93')
  await button('确认上线').click()
  await dialog.getByText(/暂时无法提交/).waitFor()
  assert.deepEqual(posts[9].body, { runId: run.id, revision, expectedId:null, requestId: posts[9].body.requestId, issue: 93 })
  reject = false
  await issue.fill('')
  await tag.fill('v1.2.4')
  await button('确认上线').click()
  await status.getByText('已提交上线请求').waitFor()
  assert.equal(await gitStatus.getByText(git.commit).count(), 0)
  assert.deepEqual(posts[10].body, { runId: run.id, revision, expectedId:null, requestId: posts[10].body.requestId, tag: 'v1.2.4' })
  assert.notEqual(posts[10].body.requestId, posts[9].body.requestId)
  const old = { ...run.release!, id:'old', relation:'older', affectedTasks:[17], service:{ releaseId:'old', version:'1'.repeat(64), taskId:42, switchedAt:now } }
  const runningService = { version:'2'.repeat(64), releaseId:'other', taskId:17, switchedAt:now }
  for (const width of [1280,320]) {
    Object.assign(run,{ release:old, releases:[old], runningService })
    await page.setViewportSize({ width, height:800 })
    await page.reload()
    await button('回退服务').click()
    await button('确认回退服务').click()
    await status.getByText('已提交回退请求').waitFor()
    const post = posts.at(-1)!
    assert.deepEqual(post,{path:'api/tasks/42/rollback', body:{ runId:run.id, revision, requestId:post.body.requestId, expectedId:'other', rollbackId:'old' }})
    const restored = { ...old, id:releaseId, rollbackId:'old', relation:'current', git:undefined, message:'运行内容核查通过' }
    Object.assign(run,{ release:restored, releases:[restored,old], runningService:{...old.service,releaseId} })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await status.getByText('回退成功',{exact:true}).waitFor()
    assert.doesNotMatch(await gitStatus.innerText(),/自动推送/)
  }
  assert.deepEqual(errors, [])
})
