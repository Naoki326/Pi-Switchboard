import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { chromium } from 'playwright-core'
import { launch, prepare, waitRun, calls } from './fixture.ts'
import { packages, sample } from './artifact-catalog-fixture.ts'

test('100 个项目切换到首屏，不访问远端 Git', { timeout: 120000 }, async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  async function setup(root?: string) {
    const fixture = root ? await import(pathToFileURL(join(root, 'test/fixture.ts')).href) : { launch }
    const app: Awaited<ReturnType<typeof launch>> = await fixture.launch()
    t.after(app.close)
    const extra = new Map<number, string>()
    for (let i = 1; i <= 100; i++) {
      const path = join(app.dir, '素材' + i), repo = join(app.dir, '源码' + i)
      mkdirSync(path); mkdirSync(repo)
      const project = await app.request('/projects', { path })
      if (project.resources) await app.request(`/projects/${project.id}/resources`, { path: repo })
      else extra.set(project.id, repo)
    }
    const page = await browser.newPage()
    const errors: string[] = []
    page.on('pageerror', e => errors.push(e.message))
    page.on('response', r => { if (!r.ok() || r.url().includes('/git/')) errors.push(r.url()) })
    // The old API can store only one path. Give both renderers the same two-resource payload.
    await page.route('**/api/desk', async route => {
      const response = await route.fetch()
      const json = await response.json()
      for (const p of json.projects) {
        if (!p.resources) p.resources = [p.path, extra.get(p.id)].map((path, n) => ({ id: p.id * 2 - 1 + n, revision: 1, path }))
        assert.equal(p.resources.length, 2)
      }
      await route.fulfill({ response, json })
    })
    await page.goto(app.url + '/#project/1')
    await page.locator('.project-heading h2', { hasText: /^素材1$/ }).waitFor()
    const samples: number[] = []
    return { samples, async finish() {
      await page.unrouteAll({ behavior: 'wait' })
      await page.close()
      assert.deepEqual(errors, [])
    }, async measure(i: number) {
      const id = i % 2 ? 99 : 100
      const elapsed = await page.evaluate(async id => {
        const link = document.querySelector<HTMLAnchorElement>(`.project-card[href="#project/${id}"]`)!
        const start = performance.now()
        link.click()
        while (document.querySelector('.project-heading h2')?.textContent !== `素材${id}`) {
          if (performance.now() - start > 3000) throw Error('项目未切换')
          await new Promise(requestAnimationFrame)
        }
        await new Promise(requestAnimationFrame)
        return performance.now() - start
      }, id)
      if (i >= 4) samples.push(elapsed)
      assert.deepEqual(errors, [])
    }}
  }
  const baseline = process.env.PROJECT_BASE && await setup(process.env.PROJECT_BASE)
  const current = await setup()
  for (let i = 0; i < 34; i++) {
    if (baseline) await baseline.measure(i)
    await current.measure(i)
  }
  if (baseline) await baseline.finish()
  await current.finish()
  const p95 = (values: number[]) => values.toSorted((a,b) => a-b)[28]
  console.log({ node: process.version, chrome: browser.version(), baseline: baseline && baseline.samples, baselineP95: baseline && p95(baseline.samples), current: current.samples, p95: p95(current.samples) })
  if (baseline) assert.ok(p95(current.samples) <= p95(baseline.samples) * 1.2 + 100)
})

test('新建不填名称也可共用目录，旧客户端只在单项登记时重开', { timeout: 25000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const reopen = () => app.request('/projects', { path: app.project })
  const first = await reopen()
  assert.equal((await reopen()).id, first.id)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.goto(app.url + '/#desk')
  await page.getByRole('button', { name: '登记项目' }).click()
  await page.getByLabel('工作目录').fill(app.project)
  const saved = page.waitForResponse(r => r.url().endsWith('/api/projects') && r.request().method() === 'POST')
  await page.getByRole('button', { name: '添加项目' }).click()
  const second = await (await saved).json()
  assert.notEqual(second.id, first.id)
  assert.equal(second.name, first.name)
  await page.waitForURL(`**/#project/${second.id}`)
  await assert.rejects(reopen(), /多个项目/)
})

for (const width of [1360, 360]) test(`动画项目先讨论再接入素材和代码，移除代码后回到原讨论 ${width}`, { timeout: 50000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: 860 }, hasTouch: true })
  page.setDefaultTimeout(6000)
  const directory = process.env.PROJECT_SHOTS ?? '.scratch/screens'
  mkdirSync(directory, { recursive: true })
  const shot = async (step: string) => {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.screenshot({ path: join(directory, `project-${width}-${step}.png`) })
  }
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const assets = join(app.dir, '动画素材'), code = join(app.dir, '镜头检索')
  mkdirSync(assets)
  execFileSync('git', ['init', '-q', '--template=', code], { timeout: 5000, env: { PATH: process.env.PATH, HOME: app.dir, GIT_CONFIG_NOSYSTEM: '1' } })
  await app.request('/projects', { name: '研究' })
  await page.goto(app.url + '/#desk')
  await button('登记项目').tap()
  await page.getByLabel('项目名称').fill('动画')
  await shot('new')
  await button('添加项目').tap()
  await page.waitForURL('**/#project/2')
  const { id } = await app.request('/tasks', { goal: '先讨论转场', projectId: 2 })
  await app.request(`/tasks/${id}/board`, { kind: 'note', requestId: 'talk', text: '保留初剪的衣服' })
  await page.reload()
  await page.getByText('先讨论转场', { exact: true }).first().waitFor()
  await shot('empty')
  await button('项目资源').tap()
  const modal = page.getByRole('dialog', { name: '项目资源' })
  const add = async (path: string) => {
    await modal.getByLabel('资源目录').fill(path)
    await button('接入目录').tap()
  }
  await add(join(app.dir, '不存在'))
  await modal.getByRole('alert').waitFor()
  await shot('missing')
  await add(assets)
  await modal.getByText(assets, { exact: true }).waitFor()
  await add(code)
  await modal.getByText(code, { exact: true }).waitFor()
  await shot('both')
  await modal.getByRole('button', { name: '关闭', exact: true }).tap()
  await page.getByLabel('Git 资源').selectOption({ label: code })
  await button('Git').tap()
  if (width < 600) await button('工作树与引用').tap()
  await page.getByText('本机工作树', { exact: true }).waitFor()
  await shot('git')
  await page.reload()
  await button('项目资源').tap()
  await modal.getByRole('button', { name: `移除 ${code}` }).tap()
  await modal.getByText(code, { exact: true }).waitFor({ state: 'detached' })
  await modal.getByText(assets, { exact: true }).waitFor()
  await shot('remaining')
  await modal.getByRole('button', { name: '关闭', exact: true }).tap()
  await page.locator('.project-card[href="#project/1"]').tap()
  await page.waitForURL('**/#project/1')
  await page.locator('.project-card[href="#project/2"]').tap()
  await page.getByText('先讨论转场', { exact: true }).first().tap()
  await page.getByText('保留初剪的衣服', { exact: true }).first().waitFor()
  await shot('discussion')
  assert.deepEqual(calls(app.dir), [])
})

for (const width of [1360, 320]) test(`工作待答复时从页面移动所属项目，保留草稿与工作现场 ${width}`, async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const { projectId, agentId } = await prepare(app, app.project, 'lead')
  const other = await request('/projects', { path: app.second })
  const scout = await request('/agents', { name: '青禾', role: '复核', provider: 'lab', model: 'scout' })
  const { id } = await request('/tasks', { goal: '调研本地部署' })
  const run = await request(`/tasks/${id}/runs`, { agentId, requestId: 'ask', collaborate: true, consultantIds: [scout.id] })
  await waitRun(app, run.id, r => r.status === 'succeeded')
  const [before] = await request('/tasks')
  assert.equal('candidates' in before, false)
  const count = calls(app.dir).length
  const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: width === 320 ? 640 : 850 }, hasTouch: true })
  page.setDefaultTimeout(12000)
  await page.goto(`${app.url}/#project/none/${id}`)
  const draft = page.getByLabel('答复内容')
  await draft.fill('保留此草稿，不发送')
  const open = page.getByRole('button', { name: '更改所属项目' })
  const modal = page.getByRole('dialog', { name: '更改所属项目' })
  const select = modal.getByLabel('目标项目')
  const confirm = modal.getByRole('button', { name: '确认更改' })
  await open.tap()
  assert.equal(await confirm.isDisabled(), true)
  await select.selectOption(String(projectId))
  await modal.getByRole('button', { name: '取消' }).tap()
  assert.equal((await request('/tasks'))[0].projectId, null)
  for (const target of [projectId, other.id, null]) {
    await open.tap()
    await select.selectOption(String(target ?? ''))
    assert.ok(await modal.evaluate(el => el.scrollWidth <= el.clientWidth))
    await confirm.tap()
    await modal.waitFor({ state: 'hidden' })
    await page.waitForURL(`**/#desk/${id}`)
    assert.equal(await draft.inputValue(), '保留此草稿，不发送')
    const expected = target === null ? before : { ...before, projectId: target, candidates: [] }
    assert.deepEqual((await request('/tasks'))[0], expected)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  }
  assert.equal(calls(app.dir).length, count)
})

test('独立作品验收后重开并移入项目，旧版仍可读，只有新交付能用项目包', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const { projectId, agentId } = await prepare(app)
  const view = sample('target')
  packages(app.project, [view])
  const { id } = await request('/tasks', { goal: '目录隔离回环' })
  const task = `/tasks/${id}`
  async function deliver(requestId: string) {
    const run = await request(task + '/runs', { agentId, requestId })
    await waitRun(app, run.id, r => r.status === 'succeeded')
    return run.id
  }
  const originalId = await deliver('independent')
  const original = `/runs/${originalId}/artifact`
  const before = await request(original)
  assert.equal(before.runId, originalId)
  assert.equal(before.kind, 'snapshot')
  assert.equal(before.catalog, undefined)
  await request(task + '/accept', { runId: before.runId })
  const [accepted] = await request('/tasks')
  await request(task + '/after-accept', { action: 'reopen', acceptanceId: accepted.acceptances[0].id, requestId: 'reopen' })
  await request(task + '/project', { fromProjectId: null, projectId })
  const currentId = await deliver('project')
  const current = `/runs/${currentId}/artifact`
  const catalog = await request(current + '/views')
  assert.equal(catalog.digest, before.digest)
  assert.deepEqual(catalog.matches, [{ projection: 0, ids: ['target'], selected: 'target' }])
  assert.equal((await request(current + '/views/target')).digest, view.pin.digest)
  assert.deepEqual(await request(original), before)
  assert.deepEqual(await request(original + '/views'), { runId: before.runId, digest: before.digest,
    matches: [{ projection: 0, ids: [], selected: null }], views: [], issues: [] })
  assert.equal((await fetch(app.url + '/api' + original + '/views/target')).status, 404)
  assert.deepEqual(await request(original + '/sections/s?digest=' + before.digest), {
    id: 's', title: '正文', blocks: [{ id: 'b', kind: 'text', text: '目录隔离正文' }],
  })

  const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROME })
  t.after(() => browser.close())
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: width === 1440 ? 960 : 844 }, hasTouch: width < 500 })
    page.setDefaultTimeout(12000)
    const modules: string[] = []
    page.on('request', r => { if (r.url().includes('/artifact/views/')) modules.push(r.url()) })
    await page.goto(`${app.url}/#desk/${id}/${originalId}`)
    await page.locator('.art-site').getByRole('button', { name: '打开阅览器' }).click()
    const reader = page.getByRole('dialog', { name: '成果阅览器' })
    const body = reader.locator('[data-block="b"] .art-text')
    const version = reader.getByLabel('正在阅读的版本')
    const target = reader.getByRole('button', { name: 'target', exact: true })
    await body.waitFor()
    assert.equal(await body.textContent(), '目录隔离正文')
    assert.equal(await version.inputValue(), originalId)
    assert.equal(await target.count(), 0)
    await version.selectOption(currentId)
    await target.waitFor()
    await version.selectOption(originalId)
    await target.waitFor({ state: 'detached' })
    await body.waitFor()
    assert.equal(await body.textContent(), '目录隔离正文')
    assert.deepEqual(modules, [])
    await page.close()
  }
})
