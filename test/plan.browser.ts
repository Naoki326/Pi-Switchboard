import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { chromium } from 'playwright-core'
import type { Task } from '../src/model.ts'
import { launch, prepare, waitRun } from './fixture.ts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

test('项目子任务在指定交付的独立副本真正读到文件，链接缺口明示', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const { projectId, agentId } = await prepare(app)
  const owner = await request('/agents', { name: '分配人', role: '协调', provider: 'lab', model: 'lead' })
  const src = await request('/tasks', { projectId, goal: '隔离发布演练：启用B' })
  const run = await request(`/tasks/${src.id}/runs`, { agentId, requestId: 'original' })
  const original = await waitRun(app, run.id, r => r.status === 'succeeded', 45000)
  const startFrom = { taskId: src.id, runId: run.id, tree: original.revision }
  const { id } = await request('/tasks', { goal: '分配指定快照', context: JSON.stringify(startFrom), projectId })
  const team = await request(`/tasks/${id}/team`, { revision: 0, ownerAgentId: owner.id, participantIds: [] })
  const lead = await request(`/tasks/${id}/runs`, { agentId: owner.id, requestId: 'plan', transferId: team.teamChanges[0].id })
  const result = await waitRun(app, lead.id, r => r.status === 'succeeded', 45000)
  const task = (await request('/tasks') as Task[]).find(task => task.parentTaskId === id)!
  assert.ok(task, result.output)
  const report = await waitRun(app, task.runs[0].id, r => r.status === 'succeeded', 45000)
  assert.match(report.output, /export default 'B'/)
  assert.match(task.context, /缺口/)
  assert.deepEqual(task.startFrom, startFrom)
  assert.equal(existsSync(join(app.project, 'src/featureB.ts')), false)
})

async function research(t: TestContext, scenario = '', secondLayer = false) {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 360, height: 780 } })
  page.setDefaultTimeout(6000)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const agents = []
  for (const name of ['林深', '甲', '乙']) agents.push(await request('/agents', { name, provider: 'lab', model: 'scout', role: '调研' }))
  const sample = crypto.randomUUID()
  const projectId = scenario === '版本提升演练' ? (await request('/projects', { path: app.project })).id : null
  const { id: root } = await request('/tasks', { projectId, goal: '分解演练：对比两地样本' + scenario, context: `样本=${sample}`, criteria: '只调查\n分别列出来源\n甲区专有数据' })
  const { id } = secondLayer ? await request(`/tasks/${root}/children`, { goal: '分解演练：对比两地样本' + scenario, criteria: `样本=${sample}` }) : { id: root }
  await request(`/tasks/${id}/board`, { kind: 'note', text: '仅在原工作讨论', requestId: 'local' })
  await request(`/tasks/${id}/team`, { revision: 0, ownerAgentId: agents[0].id, participantIds: [] })
  await page.goto(`${app.url}/#desk/${id}`)
  await button('请林深推进').click()
  await button('开始推进').click()
  const tasks = (): Promise<Task[]> => request('/tasks')
  const finished = async () => {
    const parent = (await tasks()).find(task => task.id === id)!
    const run = await waitRun(app, parent.runs[0].id, r => r.status === 'succeeded')
    return run
  }
  await page.getByRole('button', { name: '开始推进', exact: true }).waitFor({ state: 'hidden' })
  return { app, page, button, tasks, id, root, sample, finished }
}

test('仅计划、只建档都不执行；归档恢复、转交再转回不能唤醒旧分派', async t => {
  const { app, tasks, page, id, finished } = await research(t, '分步记录')
  await finished()
  const before = await tasks()
  assert.equal(before.length, 2)
  const child = before.find(task => task.parentTaskId === id)!
  assert.equal(child.runs.length, 0)
  assert.match(child.criteria, /只调查/)
  assert.match(child.criteria, /分别列出来源/)
  assert.doesNotMatch(child.criteria, /甲区专有数据/)
  await page.reload()
  const history = page.getByRole('region', { name: '拆分安排' })
  assert.match(await history.innerText(), /待建档分区/)
  assert.doesNotMatch(await history.innerText(), /已分派|已执行/)
  const { request } = app
  await request(`/tasks/${id}/dependencies`, { requestId: 'wait', target: child.id, step: '收集', action: '核对来源', inputs: [{ source: id, kind: 'delivery' }] })
  for (const archived of [true, false]) await request(`/tasks/${child.id}/archive`, { archived })
  assert.ok((await tasks()).find(task => task.id === child.id)!.dependencies![0].withdrawn)
  let parent = before.find(task => task.id === id)!
  for (const ownerAgentId of [null, parent.ownerAgentId]) {
    await request(`/tasks/${id}/team`, { ownerAgentId, revision: parent.teamChanges.at(-1)!.id, participantIds: [] })
    parent = (await tasks()).find(task => task.id === id)!
  }
  const run = await request(`/tasks/${id}/runs`, { agentId: parent.ownerAgentId, transferId: parent.teamChanges.at(-1)!.id, requestId: 'late' })
  await waitRun(app, run.id, r => r.status === 'succeeded')
  const after = await tasks()
  assert.equal(after.length, 2)
  assert.deepEqual(after.find(task => task.id === child.id)!.runs, [])
  await page.reload()
  assert.match(await history.innerText(), /归档.*剩余要求归父任务/)
  assert.match(await history.innerText(), /原交接已结束/)
})

test('一次交办，负责人独立建档并分派两项调研，只有实际执行交回读到的样本', async t => {
  const { app, page, tasks, id, sample, finished } = await research(t)
  const run = await finished()
  const children = (await tasks()).filter(task => task.parentTaskId === id)
  assert.equal(children.length, 2, run.output)
  assert.deepEqual(children.map(task => task.owner).sort(), ['乙', '甲'])
  const sessions = new Set([run.sessionId])
  for (const child of children) {
    assert.equal(child.projectId, null)
    assert.equal(child.runs.length, 1)
    const report = await waitRun(app, child.runs[0].id, r => r.status === 'succeeded')
    assert.equal(report.executor, child.owner)
    assert.equal(report.overall, undefined)
    assert.ok(report.sessionId && !sessions.has(report.sessionId))
    sessions.add(report.sessionId)
    assert.ok(report.output.includes(sample), report.output)
    assert.doesNotMatch(report.output, /仅在原工作讨论/)
  }
  await page.reload()
  const history = page.getByRole('region', { name: '拆分安排' })
  await history.waitFor()
  assert.match(await history.innerText(), /计划[\s\S]*已建档[\s\S]*已分派[\s\S]*已执行/)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
})

for (const scenario of ['merge', 'cancel', 'detach', 'archive']) test(`重排 ${scenario}：转交后只按新分派执行，撤回旧安排仍保留交付和要求去向`, async t => {
  const { app, page, button, tasks, id, finished, sample } = await research(t, '重排-' + scenario)
  await finished()
  const [a, b] = (await tasks()).filter(task => task.parentTaskId === id).sort((a, b) => a.id - b.id)
  for (const child of [a, b]) await waitRun(app, child.runs[0].id, r => r.status === 'succeeded')
  const { request } = app
  const { id: source } = await request(`/tasks/${id}/children`, { goal: '延后补的样本', ownerAgentId: a.ownerAgentId })
  const inputs = [{ source, kind: 'delivery' }]
  const arrange = (target: number, step: string) => request(`/tasks/${id}/dependencies`, { requestId: step, target, step, action: '验结果', inputs })
  const wait = await arrange(a.id, '核对样本')
  const { id: other } = await request(`/tasks/${id}/children`, { goal: '另外核查', ownerAgentId: a.ownerAgentId })
  await arrange(other, '另一步')
  await page.reload()
  await button('请林深推进').click()
  await button('开始推进').click()
  await button('开始推进').waitFor({ state: 'hidden' })
  await finished()
  await page.reload()
  const late = await request(`/tasks/${source}/runs`, { agentId: a.ownerAgentId, requestId: 'late', collaborate: false })
  await waitRun(app, late.id, r => r.status === 'succeeded')
  const after = await tasks()
  const old = after.find(task => task.id === a.id)!
  assert.equal(old.runs.length, 1)
  assert.ok(old.dependencies?.find(d => d.id === wait.id)?.withdrawn)
  assert.equal(after.find(task => task.id === other)!.runs.length, 1)
  const next = after.find(task => task.id === b.id)!
  assert.equal(next.owner, '甲', JSON.stringify(after.find(task => task.id === id)!.runs[0]))
  assert.equal(next.runs.length, 2)
  assert.equal(next.runs[0].executor, '甲')
  const report = await waitRun(app, next.runs[0].id, r => r.status === 'succeeded')
  assert.ok(report.output.includes(sample))
  assert.ok(old.runs[0].output.includes(sample))
  if (scenario === 'detach') assert.equal(old.parentTaskId, null)
  if (scenario === 'archive') assert.ok(old.archivedAt)
  const history = page.getByRole('region', { name: '拆分安排' })
  if (scenario === 'merge') {
    assert.match(next.criteria, /甲区专有数据/)
    assert.match(next.criteria, /样本分区 0/)
    assert.match(await history.innerText(), new RegExp(`剩余要求转交 #${b.id}`))
  } else {
    assert.match(await history.innerText(), /剩余要求归父任务/)
    assert.doesNotMatch(next.criteria, /甲区专有数据/)
  }
  assert.match(after.find(task => task.id === id)!.criteria, /甲区专有数据/)
})

test('首次推进中建档、读取并采用实际交付；最后一个子任务脱离后仍可查阅原依据', async t => {
  const { app, id, tasks, page, sample, finished } = await research(t, '当轮采用')
  const first = await finished()
  const child = (await tasks()).find(task => task.parentTaskId === id)!
  const report = await waitRun(app, child.runs[0].id, r => r.status === 'succeeded')
  assert.ok(report.output.includes(sample))
  assert.equal(first.overall?.reviewIds.length, 1, first.output)
  const parent = (await tasks()).find(task => task.id === id)!
  const choice = parent.overall!.reviews.find(r => first.overall!.reviewIds.includes(r.id))!
  assert.equal(choice.runId, report.id)
  assert.equal(choice.evidence, report.output)
  const later = await app.request(`/tasks/${id}/runs`, { agentId: parent.ownerAgentId, requestId: 'detach', transferId: first.transferId })
  await waitRun(app, later.id, r => r.status === 'succeeded')
  const after = await tasks()
  assert.equal(after.find(task => task.id === child.id)!.parentTaskId, null)
  assert.deepEqual(after.find(task => task.id === id)!.overall?.reviewIds, [])
  await page.goto(`${app.url}/#desk/${id}/${first.id}`)
  await page.reload()
  const basis = page.getByRole('region', { name: '本次交付依据' })
  assert.ok((await basis.innerText()).includes(report.output))
  await basis.locator(`a[href="#desk/${child.id}/${report.id}"]`).click()
  await page.getByText(report.output, { exact: true }).first().waitFor()
  const project = await app.request('/projects', { path: app.project })
  await app.request(`/tasks/${child.id}/project`, { projectId: project.id, fromProjectId: null })
  assert.ok(!(await tasks()).find(task => task.id === id)!.overall?.reviews.length)
})

test('提升没有文件差异的项目调查：原树不重派，修改后同人同题可以再次核对', async t => {
  const { app, page, tasks, id, finished } = await research(t, '版本提升演练')
  await finished()
  await page.getByRole('region', { name: '拆分安排' }).getByText(/提升自/).first().waitFor({ timeout: 45000 })
  await page.getByRole('button', { name: '请林深推进', exact: true }).waitFor({ timeout: 45000 })
  const source = (await tasks()).find(task => task.id === id)!
  assert.equal(source.reviews.length, 2)
  const [second, first] = source.reviews
  assert.equal(second.executor, first.executor)
  assert.equal(first.revision, null)
  assert.ok(second.revision)
  const result = await app.request(`/runs/${second.id}/report`)
  assert.match(result.changes.patch, /新版采样/)
})

test('提升只阻止原分工重派，不拦另一位成员独立核对同一问题', async t => {
  const { page, tasks, id, finished } = await research(t, '另派提升演练')
  await finished()
  await page.getByRole('region', { name: '拆分安排' }).getByText(/提升自/).first().waitFor({ timeout: 12000 })
  await page.getByRole('button', { name: '请林深推进', exact: true }).waitFor()
  const source = (await tasks()).find(task => task.id === id)!
  assert.deepEqual(source.reviews.map(r => r.executor).sort(), ['乙', '甲'])
})

for (const scenario of ['提升演练', '同级提升演练', '关联提升演练']) test(`${scenario}：普通检查先回报，再提升剩余目标，重启仍只有一次派发`, async t => {
  const { app, page, tasks, id, root, sample, finished } = await research(t, scenario, scenario !== '提升演练')
  await finished()
  await page.getByRole('region', { name: '拆分安排' }).getByText(/提升自/).first().waitFor({ timeout: 12000 })
  await page.getByRole('button', { name: '请林深推进', exact: true }).waitFor()
  const all = await tasks()
  const source = all.find(task => task.id === id)!
  assert.equal(source.reviews.length, 1)
  assert.equal(all.length, id === root ? 3 : 4)
  const next = all.find(task => task.goal === '继续调查样本遗漏')!
  assert.equal(next.owner, '乙')
  assert.equal(next.parentTaskId, scenario.startsWith('关联') ? null : root)
  assert.equal(next.runs.length, 1)
  const report = await waitRun(app, next.runs[0].id, r => r.status === 'succeeded')
  assert.ok(report.output.includes(sample))
  assert.doesNotMatch(next.context, /未选内容/)
  assert.doesNotMatch(next.criteria, /甲区专有数据|样本=/)
  if (id === root) {
    await page.getByRole('button', { name: '修改 只调查' }).click()
    await page.getByLabel('新要求').fill('仅核对现场编号')
    await page.getByRole('button', { name: '记录变更' }).click()
    await page.getByRole('region', { name: '拆分安排' }).getByText(/仅核对现场编号.*待核对/).first().waitFor()
  }
  await app.close()
  const again = await launch(app.dir)
  t.after(again.close)
  await page.goto(`${again.url}/#desk/${next.id}`)
  await page.getByRole('link', { name: `提升自工作 #${id}` }).waitFor()
  const saved: Task[] = await again.request('/tasks')
  if (id === root) for (const task of saved.filter(task => task.parentTaskId === root)) {
    assert.match(task.criteria, /仅核对现场编号/)
    assert.match(task.criteria, /分别列出来源/)
  }
  assert.equal(saved.find(task => task.id === next.id)!.runs.length, 1)
  assert.match(saved.find(task => task.id === next.id)!.context, new RegExp(sample))
  if (scenario.startsWith('同级')) {
    const project = await again.request('/projects', { path: again.project })
    await again.request(`/tasks/${root}/project`, { projectId: project.id, fromProjectId: null })
    await page.goto(`${again.url}/#desk/${root}`)
    await page.reload()
    await page.getByRole('heading', { name: '分解演练：对比两地样本' + scenario }).waitFor()
    assert.doesNotMatch(await page.getByRole('main').innerText(), /继续调查样本遗漏/)
  }
})

test('核对具体交付后改变一项：沿来源更新相关工作，保留原证据和未变要求，不冒充执行已读', async t => {
  const { app, page, tasks, id, button, sample, finished } = await research(t)
  await finished()
  const [a, b] = (await tasks()).filter(task => task.parentTaskId === id).sort((a, b) => a.id - b.id)
  for (const child of [a, b]) await waitRun(app, child.runs[0].id, r => r.status === 'succeeded')
  assert.match(a.criteria, /只调查/)
  assert.match(a.criteria, /甲区专有数据/)
  assert.doesNotMatch(b.criteria, /甲区专有数据/)
  await page.reload()
  await button('请林深推进').click()
  await button('开始推进').click()
  const plan = page.getByRole('region', { name: '拆分安排' })
  await plan.getByText(/成果已证明/).first().waitFor()
  const edit = page.getByRole('region', { name: '要求与验收' })
  await edit.getByRole('button', { name: '修改 甲区专有数据' }).click()
  await page.getByLabel('新要求').fill('甲区样本倒序')
  await button('记录变更').click()
  await plan.getByText(/甲区样本倒序.*已记录.*待核对/).waitFor()
  const changed = await tasks()
  const overall = changed.find(task => task.id === id)!.overall!
  assert.ok(overall.requirements.includes('甲区样本倒序'))
  assert.ok(!overall.requirements.includes('甲区专有数据'))
  const updated = changed.find(task => task.id === a.id)!
  assert.equal(updated.runs.length, 1)
  assert.match(updated.criteria, /分别列出来源/)
  assert.doesNotMatch(updated.criteria, /甲区专有数据/)
  assert.equal((await tasks()).find(task => task.id === b.id)!.criteria, b.criteria)
  await page.goto(`${app.url}/#desk/${a.id}`)
  await edit.getByText(/甲区样本倒序/).first().waitFor()
  const row = edit.getByRole('listitem').filter({ hasText: '甲区样本倒序' })
  await row.getByRole('button', { name: '甲区样本倒序', exact: true }).click()
  assert.match(await row.innerText(), /甲区专有数据/)
  assert.match(await row.innerText(), new RegExp(`工作 #${id}[\\s\\S]*决定 #`))
  await row.locator('.req-status').click()
  assert.match(await row.innerText(), /旧版依据.*逐字比对甲区采集编号/)
  await button('请甲推进').click()
  await button('开始推进').click()
  await row.getByText('待核对', { exact: true }).click()
  assert.match(await row.innerText(), /执行已获得/)
  const latest = (await tasks()).find(task => task.id === a.id)!.runs[0]
  const report = await waitRun(app, latest.id, r => r.status === 'succeeded')
  assert.equal(report.sessionId, a.runs[0].sessionId)
  assert.ok(report.output.includes([...sample].reverse().join('')))
  assert.doesNotMatch(await row.innerText(), /成果已证明/)
})
