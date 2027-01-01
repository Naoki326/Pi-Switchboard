import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import type { Task } from '../src/model.ts'
import { calls, launch, prepare, waitRun } from './fixture.ts'

async function coordinator(t: TestContext, project = false) {
  let app = await launch()
  t.after(() => app.close())
  const { projectId, agentId } = await prepare(app)
  const { id: parent } = await app.request('/tasks', { goal: '联合验证', projectId: project ? projectId : null })
  const path = (id: number) => `/tasks/${id}`
  const request = (url: string, data?: object) => app.request(url, data)
  const task = async (id: number) => (await request('/tasks') as Task[]).find(item => item.id === id)!
  const child = async (goal: string, ownerAgentId = agentId) => (await request(path(parent) + '/children', { goal, ownerAgentId })).id as number
  const start = (id: number, fields: object = {}) => request(path(id) + '/runs', {
    agentId, requestId: crypto.randomUUID(), collaborate: false, ...fields,
  })
  async function run(id: number, fields?: object) {
    const result = await start(id, fields)
    return waitRun(app, result.id, r => r.status === 'succeeded', 45000)
  }
  async function continued(id: number, count = 1) {
    const end = Date.now() + 10000
    while ((await task(id)).runs.length < count && Date.now() < end) await delay(80)
    const runs = (await task(id)).runs
    assert.equal(runs.length, count, JSON.stringify(await task(id)))
    return waitRun(app, runs[0].id, r => r.status === 'succeeded', 45000)
  }
  async function transfer(id: number, ownerAgentId: number | null) {
    const revision = (await task(id)).teamChanges.at(-1)?.id ?? 0
    return request(path(id) + '/team', { revision, ownerAgentId, participantIds: [] })
  }
  return { get app() { return app }, transfer, request, parent, child, task, start, run, continued, agentId,
    async restart() { await app.close(); app = await launch(app.dir) } }
}

async function family(t: TestContext, project = false) {
  const f = await coordinator(t, project)
  const source = await f.child('读取 src/start.ts')
  const target = await f.child(project ? '隔离发布演练：启用B' : '对照调查')
  const plan = (fields: object = {}) => f.request(`/tasks/${f.parent}/dependencies`, {
    requestId: crypto.randomUUID(), target, step: '联调', action: '核对组合', inputs: [{ source, kind: 'version' }], ...fields,
  })
  return Object.assign(f, { source, target, plan })
}

for (const width of [1360,320]) test(`工作台可安排接续，关页后核对交回、条件与执行 · ${width}`, async t => {
  const f = await family(t)
  const { parent, target, source } = f
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const open = async (id: number) => {
    const page = await browser.newPage({ viewport: { width, height: 700 } })
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => assert.fail(error.message))
    await page.goto(`${f.app.url}/#desk/${id}`)
    return page
  }
  const page = await open(parent)
  await page.getByRole('button', { name: '安排接续' }).click()
  const form = page.getByRole('dialog')
  await form.getByLabel('接续工作').selectOption(String(target))
  await form.getByLabel('步骤名称').fill('组合验证')
  await form.getByLabel('前置工作').selectOption(String(source))
  await form.getByLabel('等待条件').selectOption('delivery')
  await form.getByLabel('满足后做什么').fill('对读两份结果')
  assert.ok(await form.evaluate(el => el.scrollWidth <= el.clientWidth))
  await form.getByRole('button', { name: '保存安排' }).click()
  const section = page.getByRole('region', { name: '等待与接续' })
  await section.getByText(/对读两份结果/).waitFor()
  assert.match(await section.innerText(), /等.*北辰.*交付/)
  await page.close()
  const delivery = await f.run(source)
  const run = await f.continued(target)
  const next = await open(target)
  const detail = next.getByRole('region', { name: '等待与接续' })
  await detail.getByText(/条件满足/).waitFor()
  assert.match(await detail.innerText(), /组合验证/)
  for (const r of [run,delivery]) assert.ok(await detail.locator(`a[href$="/${r.id}"]`).count())
  assert.ok(await next.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
})

test('本人负责时可以指定执行者等待交付，期间独立调查照常进行', async t => {
  const f = await family(t)
  const { parent, agentId, source } = f
  const slow = await f.child('接续演练：延迟回报')
  const separate = await f.start(slow)
  const inputs = [{ source, kind: 'delivery' }]
  await f.plan({ target: parent, agentId, inputs })
  await f.run(source)
  const next = await f.continued(parent)
  assert.equal(next.agentId,agentId)
  assert.equal((await f.task(parent)).ownerAgentId,null)
  assert.equal((await f.task(slow)).runs[0].status,'running')
  await f.request(`/runs/${separate.id}/stop`, {})
  await waitRun(f.app, separate.id, r => r.status === 'stopped')
})

test('父项接回后，已派发步骤产生的原问题只能留答复，不能再唤醒', async t => {
  const f = await family(t)
  const { parent, source, agentId } = f
  const lead = await f.request('/agents', { name: '林深', role: '核对边界', provider: 'lab', model: 'lead' })
  const target = await f.child('确认边界',lead.id)
  await f.transfer(parent,agentId)
  await f.plan({ target, inputs: [{ source, kind: 'delivery' }] })
  await f.run(source)
  await f.continued(target)
  const q = (await f.task(target)).board.find(b => b.kind === 'question')!
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.goto(`${f.app.url}/#desk/${parent}`)
  await page.getByRole('button', { name: /撤下安排/ }).waitFor()
  await f.transfer(parent,null)
  await f.transfer(parent,agentId)
  await page.goto(`${f.app.url}/#desk/${target}`)
  await page.reload()
  await page.getByLabel('答复内容').fill('只对照已公开材料')
  assert.equal(await page.getByRole('button', { name: '答复并继续' }).count(), 0)
  await page.getByRole('button', { name: '仅记录答复' }).click()
  await page.getByLabel('答复内容').waitFor({ state: 'hidden' })
  await assert.rejects(f.request(`/board/${q.id}/answer`, { text: '只对照已公开材料', resume: true }), /撤下/)
  assert.equal((await f.task(target)).runs.length, 1)
})

test('验收结束协调项的本轮安排，重开后收到交付也不能跨修订启动', async t => {
  const f = await coordinator(t)
  const { parent } = f
  // 先取得完整交付，再安排追加联调；已有分工却缺汇总依据的阶段稿不能验收。
  const final = await f.run(parent)
  assert.equal(final.submission?.kind, 'formal')
  const source = await f.child('读取 src/start.ts')
  const target = await f.child('对照调查')
  const path = `/tasks/${parent}`
  const { id } = await f.request(path + '/dependencies', { requestId: 'follow-up', target, step: '联调',
    action: '核对组合', inputs: [{ source, kind: 'delivery' }] })
  const [waiting] = (await f.task(parent)).dependencies!
  assert.equal(waiting.id, id)
  assert.ok(!waiting.withdrawn && !waiting.error && !waiting.runId)
  await f.request(path + '/accept', { runId: final.id })
  const closed = await f.task(parent)
  assert.equal(closed.acceptedRunId, final.id)
  assert.equal(closed.closedAt, closed.acceptedAt)
  assert.ok(closed.dependencies![0].withdrawn)
  const first = await f.run(source)
  assert.equal(first.submission?.kind, 'formal')
  assert.equal((await f.task(target)).runs.length, 0)
  assert.deepEqual((await f.task(parent)).dependencies![0].withdrawn, closed.dependencies![0].withdrawn)
  const receipt = await f.request(path + '/after-accept', { action: 'reopen', acceptanceId: closed.acceptances[0].id, requestId: 'again' })
  const delivered = await f.run(source)
  assert.notEqual(delivered.id, first.id)
  assert.equal(delivered.submission?.kind, 'formal')
  assert.equal((await f.task(target)).runs.length, 0)
  const reopened = await f.task(parent)
  assert.equal(reopened.workRevision, receipt.entryId)
  assert.equal(reopened.startingRunId, final.id)
  assert.equal(reopened.closedAt, null)
  assert.deepEqual(reopened.dependencies![0].withdrawn, closed.dependencies![0].withdrawn)
})

test('负责人按现行目标找到前置；移项目后只有原范围保留接续交接', async t => {
  const f = await family(t)
  const { source, target, parent, agentId } = f
  await f.request(`/tasks/${source}/requirements`, { key: `${source}:0`, decision: 0, text: '核验新样本' })
  const team = await f.transfer(parent, agentId)
  await f.request(`/tasks/${parent}/board`, { text: `接续演练：等核验新样本再推进 #${target}`, kind: 'note', requestId: 'goal' })
  await f.run(parent, { transferId: team.teamChanges.at(-1).id, collaborate: true })
  const plan = (await f.task(target)).dependencies?.[0]
  assert.equal(plan?.inputs[0].source, source)
  const { id } = await f.request('/projects', { path: f.app.second })
  await f.request(`/tasks/${target}/project`, { projectId: id, fromProjectId: null })
  assert.ok((await f.task(parent)).dependencies![0].withdrawn)
  assert.equal((await f.task(target)).dependencies, undefined)
  await f.run(target)
  assert.doesNotMatch(calls(f.app.dir).at(-1)!.input, /原项目样本编号/)
})

test('同轮同一步的不同动作各接续一次，重复声明仍去重', async t => {
  const f = await family(t)
  const { source, target, parent, agentId } = f
  await f.request(`/tasks/${parent}/board`, { text: `接续演练：等 #${source} 再推进 #${target}，另做对照`, kind: 'note', requestId: 'both' })
  const team = await f.transfer(parent, agentId)
  await f.run(parent, { transferId: team.teamChanges.at(-1).id, collaborate: true })
  await f.run(source)
  const plans = (await f.task(target)).dependencies!
  assert.deepEqual(plans.map(p => p.action).sort(), ['核实依据', '独立对照'])
  assert.equal(new Set(plans.map(p => p.runId)).size, 2)
  for (const plan of plans) await waitRun(f.app, plan.runId!, r => r.status === 'succeeded')
})

test('负责人两次声明同一步只接续一次；同一原问题引用两处，只记答复不派发', async t => {
  const f = await family(t)
  const { source, target, parent, agentId } = f
  const lead = await f.request('/agents', { name: '林深', role: '询问边界', provider: 'lab', model: 'lead' })
  await f.run(source, { agentId: lead.id, collaborate: true, consultantIds: [] })
  const question = (await f.task(source)).board.find(entry => entry.kind === 'question')!
  for (const id of [parent,target]) await f.request(`/tasks/${id}/dependencies`, { op: 'reference', target: id, questionId: question.id })
  await f.request(`/board/${question.id}/answer`, { text: '只调查', resume: false })
  for (const id of [parent,target]) {
    const task = await f.task(id)
    assert.equal(task.questionRefs![0].answer, '只调查')
    assert.equal(task.board.length, 0)
    assert.equal(task.runs.length, 0)
  }
  await f.request(`/tasks/${parent}/board`, { text: `接续演练：等 #${source} 再推进 #${target}`, kind: 'note', requestId: 'scope' })
  const team = await f.transfer(parent, agentId)
  await f.run(parent, { transferId: team.teamChanges.at(-1).id, collaborate: true })
  assert.equal((await f.task(parent)).dependencies?.length, 1)
  await f.run(source)
  await f.continued(target)
  assert.equal(calls(f.app.dir).length, 4)
})

test('中断先核实原执行；重启不补发，显式重试沿用原交付并保留尝试', async t => {
  const f = await family(t)
  const { source, parent } = f
  const target = await f.child('接续演练：延迟回报')
  const { id } = await f.plan({ target, inputs: [{ source, kind: 'delivery' }] })
  const delivery = await f.run(source)
  const first = (await f.task(target)).runs[0]
  await waitRun(f.app, first.id, r => !!r.sessionId)
  await f.restart()
  assert.equal((await f.task(target)).runs[0].status, 'interrupted')
  await f.run(source)
  assert.equal((await f.task(target)).runs.length, 1)
  const retry = () => f.request(`/tasks/${parent}/dependencies`, { op: 'retry', planId: id, requestId: '核实后重试' })
  await Promise.all([retry(), retry()])
  const result = await f.task(target)
  assert.equal(result.runs.length, 2)
  assert.equal(result.runs[1].id, first.id)
  assert.equal(result.dependencies![1].inputs[0].matched?.id, delivery.id)
  await f.request(`/runs/${result.runs[0].id}/stop`, {})
  await waitRun(f.app, result.runs[0].id, r => r.status === 'stopped')
})

test('步骤互等指出缺口，撤下并换序后只按具名步骤交付接续，不取无关回报', async t => {
  const f = await family(t)
  const { parent, source, target } = f
  const inputs = [{ source, kind: 'delivery', sourceStep: '样例' }]
  const first = await f.plan({ inputs })
  const second = await f.plan({ target: source, step: '样例', inputs: [{ source: target, kind: 'delivery', sourceStep: '联调' }] })
  const plans = (await f.task(parent)).dependencies!
  assert.deepEqual(plans[0].cycle, [first.id, second.id])
  await f.run(source)
  assert.equal((await f.task(target)).runs.length, 0)
  await f.request(`/tasks/${parent}/dependencies`, { op: 'withdraw', planId: second.id })
  assert.ok(!(await f.task(parent)).dependencies![0].cycle)
  const other = await f.child('参照资料')
  await f.plan({ target: source, step: '样例', inputs: [{ source: other, kind: 'delivery' }] })
  await f.run(other)
  await f.continued(target)
  const sample = (await f.task(source)).runs[0]
  assert.equal((await f.task(target)).dependencies![0].inputs[0].matched?.id, sample.id)
})

test('子任务接回再转回不复活，父项其余安排继续；父项接回再转回不影响子项独立安排', async t => {
  const f = await family(t)
  const { parent, target, source, agentId } = f
  await f.transfer(parent, agentId)
  const sibling = await f.child('不受影响')
  const inputs = [{ source, kind: 'delivery' }]
  await f.plan({ inputs })
  await f.plan({ inputs, target: sibling })
  await f.transfer(target, null)
  await f.transfer(target, agentId)
  await f.run(source)
  await f.continued(sibling)
  assert.equal((await f.task(target)).runs.length, 0)
  assert.equal((await f.task(parent)).ownerAgentId, agentId)
  await f.plan({ inputs, step: '换方案' })
  await f.request(`/tasks/${sibling}/dependencies`, { inputs, step: '独立跟进', action: '复验', target: sibling, requestId: 'own' })
  await f.transfer(parent, null)
  await f.transfer(parent, agentId)
  await f.restart()
  const late = await f.run(source)
  await f.continued(sibling, 2)
  assert.equal((await f.task(source)).runs[0].id, late.id)
  const child = await f.task(target)
  assert.equal(child.runs.length, 0)
  assert.ok(child.dependencies!.every(plan => plan.withdrawn))
  assert.equal(calls(f.app.dir).length, 4)
})

test('暂停只停止关联执行，不停同个子项另行委派；迟到交付不再触发', async t => {
  const f = await family(t)
  const { source, parent, target } = f
  const slow = await f.child('接续演练：延迟回报')
  const inputs = [{ source, kind: 'delivery' }]
  const separate = await f.start(slow)
  await f.plan({ inputs, target: slow })
  await f.run(source)
  const linked = (await f.task(slow)).runs[0]
  assert.notEqual(linked.id, separate.id)
  await waitRun(f.app, linked.id, r => !!r.sessionId)
  await f.plan({ inputs })
  await f.request(`/tasks/${parent}/dependencies`, { op: 'pause' })
  await waitRun(f.app, linked.id, r => r.status === 'stopped')
  await f.run(source)
  assert.equal((await f.task(target)).runs.length, 0)
  const record = (await f.task(parent)).dependencies![0]
  assert.ok(record.withdrawn?.stopping.includes(linked.id))
  assert.equal((await f.task(slow)).runs.find(r => r.id === separate.id)?.status, 'running')
  await f.request(`/runs/${separate.id}/stop`, {})
  await waitRun(f.app, separate.id, r => r.status === 'stopped')
})

test('只认人的指定验收；不同步骤并行，多份结果一次满足也只启动一次', async t => {
  const f = await family(t)
  const { source, target } = f
  const other = await f.child('独立材料')
  const selected = await f.run(source)
  await f.plan({ inputs: [{ source, kind: 'acceptance', runId: selected.id }, { source: other, kind: 'delivery' }] })
  const [unrelated, material] = await Promise.all([f.run(target), f.run(other), f.run(source)])
  await f.request(`/tasks/${source}/board`, { kind: 'decision', text: '已复核通过', requestId: 'review' })
  const before = await f.task(target)
  assert.deepEqual(before.runs.map(r => r.id), [unrelated.id])
  assert.ok(!before.dependencies![0].inputs[0].matched)
  assert.equal(before.dependencies![0].inputs[1].matched?.id, material.id)
  const accept = () => f.request(`/tasks/${source}/accept`, { runId: selected.id })
  await Promise.all([accept(),accept()])
  const result = await f.continued(target, 2)
  const after = await f.task(target)
  assert.equal(after.dependencies![0].inputs[0].matched?.id, selected.id)
  assert.equal(after.dependencies![0].runId, result.id)
  assert.equal(after.acceptedAt, null)
  assert.equal(calls(f.app.dir).length, 5)
})

test('停止、失败和取消保留证据，重新开启后的结果不能恢复原安排', async t => {
  const f = await family(t)
  const source = await f.child('接续演练：延迟回报')
  await f.plan({ inputs: [{ source, kind: 'delivery' }] })
  const slow = await f.start(source)
  await waitRun(f.app, slow.id, r => !!r.sessionId)
  await f.request(`/runs/${slow.id}/stop`, {})
  await waitRun(f.app, slow.id, r => r.status === 'stopped')
  assert.equal((await f.task(f.parent)).dependencies![0].inputs[0].received?.status, 'stopped')
  const absent = await f.request('/agents', { name: '临时成员', role: '访问不可用模型', provider: 'lab', model: 'missing' })
  const failed = await f.start(source, { agentId: absent.id })
  await waitRun(f.app, failed.id, r => r.status === 'failed')
  const wait = (await f.task(f.parent)).dependencies![0]
  assert.equal(wait.inputs[0].received?.status, 'failed')
  assert.ok(!wait.inputs[0].matched)
  assert.equal((await f.task(f.target)).runs.length, 0)
  const canceled = await f.request(`/tasks/${source}/cancel`, { latestRunId: failed.id, lastEntryId: null })
  await f.request(`/tasks/${source}/reopen`, canceled)
  assert.ok((await f.task(f.parent)).dependencies![0].withdrawn)
})

test('等待普通交付的安排不能在换仓后自动获得新根', { timeout: 30000 }, async t => {
  const f = await family(t, true)
  const projectId = (await f.task(f.source)).projectId
  await f.plan({ inputs: [{ source: f.source, kind: 'delivery' }] })
  await f.request(`/projects/${projectId}/resources`, { id: 1, revision: 1, path: f.app.second })
  await f.run(f.source)
  await t.waitFor(async () => {
    const plan = (await f.task(f.parent)).dependencies![0]
    assert.ok(plan.runId || plan.error)
  })
  assert.equal((await f.task(f.target)).runs.length, 0)
  assert.match((await f.task(f.parent)).dependencies![0].error!, /资源/)
})

test('已选交付接入第二目录后仍从原树开发；接续不能将第二目录的输入标成第一目录', { timeout: 55000 }, async t => {
  const f = await family(t, true)
  const first = await f.run(await f.child('隔离发布演练：启用A'))
  assert.ok(first.revision)
  const projectId = (await f.task(f.source)).projectId
  const { id } = await f.request('/tasks', { goal: '隔离发布演练：启用C', projectId,
    startFrom: { taskId: first.taskId, runId: first.id, tree: first.revision } })
  await f.transfer(id, f.agentId)
  const second = await f.request(`/projects/${projectId}/resources`, { path: f.app.second })
  const part = await f.request(`/tasks/${id}/children`, { goal: '隔离发布演练：启用B' })
  const other = await f.run(part.id, { resource: { id: second.resources[1].id, revision: 1 } })
  assert.ok(other.revision)
  await f.request(`/tasks/${id}/dependencies`, { requestId: 'pinned', target: id, step: '另行开发', action: '对照',
    inputs: [{ source: part.id, kind: 'version', runId: other.id }] })
  await t.waitFor(async () => {
    const result = (await f.task(id)).dependencies![0]
    assert.ok(result.runId || result.error)
  })
  const task = await f.task(id)
  assert.equal(task.runs.length, 0)
  assert.match(task.dependencies![0].error!, /资源/)
  const derived = await f.run(id)
  const { changes } = await f.request(`/runs/${derived.id}/report`)
  assert.equal(changes.base, first.revision)
  assert.deepEqual(changes.files, ['src/featureC.ts'])
})

test('报告不解锁开发，重启后从交付树接续一次；实际交付含前置文件，差异只含本步', async t => {
  const f = await family(t, true)
  const { source, target, parent } = f
  const requestId = crypto.randomUUID()
  const [plan, repeated] = await Promise.all([f.plan({ requestId }), f.plan({ requestId })])
  assert.equal(plan.id, repeated.id)
  const report = await f.run(source)
  assert.equal(report.revision, null)
  await f.restart()
  assert.equal((await f.task(target)).runs.length, 0)
  const wait = (await f.task(parent)).dependencies![0]
  assert.equal(wait.inputs[0].received?.id, report.id)
  assert.ok(!wait.inputs[0].matched)
  const input = { question: '隔离发布演练：启用A', sourceRunId: report.id, requestId: crypto.randomUUID() }
  const delivery = await f.run(source, input)
  assert.ok(delivery.revision)
  await Promise.all([f.start(source, input), f.start(source, input)])
  const next = await f.continued(target)
  const { changes } = await f.request(`/runs/${next.id}/report`)
  assert.equal(changes.base, delivery.revision)
  assert.deepEqual(changes.files, ['src/featureB.ts'])
  for (const feature of ['A','B']) {
    const file = `src/feature${feature}.ts`
    const bytes = execFileSync('git', ['--git-dir=' + join(f.app.dir, 'development', changes.root), 'show', changes.tree + ':' + file], { encoding: 'utf8' })
    assert.equal(bytes.trim(), `export default '${feature}'`)
    assert.equal(existsSync(join(f.app.project, file)), false)
  }
  await f.restart()
  const result = (await f.task(target)).dependencies![0]
  assert.equal(result.inputs[0].matched?.id, delivery.id)
  assert.equal(result.runId, next.id)
  assert.equal((await f.task(target)).runs.length, 1)
  assert.equal(calls(f.app.dir).length, 3)

  // A pre-existing task start cannot override a later, explicitly selected step start.
  const { id } = await f.request('/tasks', { goal: '隔离发布演练：启用C', projectId: (await f.task(target)).projectId,
    startFrom: { taskId: target, runId: next.id, tree: next.revision } })
  await f.transfer(id,f.agentId)
  const part = await f.request(`/tasks/${id}/children`, { goal: '隔离发布演练：启用A' })
  const pinned = await f.run(part.id)
  await f.request(`/tasks/${id}/dependencies`, { requestId: 'pinned', target: id, step: '另行开发', action: '对照',
    inputs: [{ source: part.id, kind: 'version', runId: pinned.id }] })
  const derived = await f.continued(id)
  const report2 = await f.request(`/runs/${derived.id}/report`)
  assert.equal(report2.changes.base, pinned.revision)
  assert.deepEqual(report2.changes.files, ['src/featureC.ts'])
})
