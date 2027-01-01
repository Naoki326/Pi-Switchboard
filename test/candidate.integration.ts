import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { launch, prepare, waitRun } from './fixture.ts'
import { chromium } from 'playwright-core'
import type { CodeStart, RunSummary, Task } from '../src/model.ts'

const experiment = `
const { readFileSync: read, writeFileSync: write, mkdirSync, existsSync, unlinkSync } = require('node:fs')
const [name, fix] = process.argv.slice(2)
const edit = (from, to) => write('common', read('common','utf8').replace(from,to))
if (name === 'inquiry') {
  write('inquiry.cjs', "module.exports = bus => bus.emit('action', 'inquiry')")
  mkdirSync('docs',{recursive:true}); write('docs/rules.md','追问只讨论')
} else if (name === 'feedback') {
  const condition = fix ? "if (type !== 'feedback') return;" : ''
  write('feedback.cjs', "module.exports = bus => bus.on('action', type => {" + condition + "bus.emit('modify'); bus.emit('deliver',type)})")
} else if (name === 'a') {
  edit('first','FIRST'); write('a','one'); write('excluded','not selected')
} else if (name === 'b') {
  edit('last','LAST'); write('b','two')
} else if (name === 'dependent') {
  write('a', read('a','utf8') + ' then two')
} else if (name === 'directory') {
  unlinkSync('online'); mkdirSync('online'); write('online/page','child')
} else if (name === 'left') {
  edit('first','LEFT'); unlinkSync('online'); write('image.bin',Buffer.from([0,1]))
} else if (name === 'right') {
  edit('first','RIGHT'); write('online','modified'); write('image.bin',Buffer.from([0,2]))
  if (fix) {
    edit('RIGHT','first'); edit('last','RIGHT'); write('online','live'); unlinkSync('image.bin')
  }
}
console.log(name)
`
const check = `
const assert = require('node:assert/strict')
const bus = new (require('node:events').EventEmitter)()
const fs = require('node:fs')
let modifications = 0, delivered = []
bus.on('modify', () => modifications++)
bus.on('deliver', type => delivered.push(type))
if (fs.existsSync('feedback.cjs')) require('./feedback.cjs')(bus)
if (fs.existsSync('inquiry.cjs')) {
  require('./inquiry.cjs')(bus)
  console.log('追问派发修改', modifications)
  assert.equal(modifications, 0)
  assert.deepEqual(delivered, [])
}
if (fs.existsSync('feedback.cjs')) {
  bus.emit('action','feedback')
  assert.equal(modifications, 1)
  assert.deepEqual(delivered, ['feedback'])
  console.log('正式意见回应', delivered.length)
}
fs.writeFileSync('temporary', 'not part of candidate')
`
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c','user.name=Lab','-c','user.email=test@localhost',...args], { cwd, encoding: 'utf8' })
}
async function lab(t: TestContext, criteria = '') {
  const app = await launch()
  t.after(app.close)
  const { request, project, dir } = app
  const { projectId, agentId } = await prepare(app)
  const remote = join(dir, 'remote.git')
  const write = (name: string, value: string) => writeFileSync(join(project, name), value)
  write('experiment.cjs', experiment)
  write('check.cjs', check)
  write('common', 'first\nmiddle\nlast\n')
  write('online', 'live')
  git(project, 'init', '-qb', 'main')
  git(project, 'add', '.')
  git(project, 'commit', '-qm', 'original')
  git(project, 'clone', '--bare', '.', remote)
  write('draft', 'staged')
  git(project, 'add', 'draft')
  write('draft', 'working')
  const service = createServer((_, res) => res.end(readFileSync(join(project, 'common'))))
  service.listen(0, '127.0.0.1')
  await once(service, 'listening')
  t.after(() => { service.close() })
  const state = async () => [git(project,'branch','--show-current'), git(project,'rev-parse','HEAD'), git(project,'ls-files','--stage'),
    git(project,'status','--porcelain'), readFileSync(join(project,'draft'),'utf8'), git(remote,'show-ref'),
    await (await fetch('http://127.0.0.1:' + (service.address() as { port: number }).port)).text()]
  const before = await state()
  const goal = '核实组合行为'
  const { id } = await request('/tasks', { projectId, goal, criteria })
  const root = `/tasks/${id}`
  async function run(taskId: number, source?: string) {
    const r = await request(`/tasks/${taskId}/runs`, { requestId: crypto.randomUUID(), agentId,
      ...source && { sourceRunId: source, question: '按联调结果修正' } })
    return waitRun(app, r.id, r => r.status === 'succeeded', 45000)
  }
  async function child(name: string, startFrom?: CodeStart) {
    const task = await request(root + '/children', { goal: '组合实验 ' + name, startFrom })
    return run(task.id)
  }
  const adopt = (r: RunSummary, paths?: string[]) => request(root + '/child-review', { runId: r.id, requirement: goal,
    decision: paths ? 'part' : 'full', paths, content: '实验修改', purpose: '联调', evidence: r.output })
  const combine = (command?: string) => request(root + '/candidates', { command })
  function show(rev: { root: string; tree: string }, name: string) {
    return git(join(dir, 'development', rev.root), 'show', `${rev.tree}:${name}`)
  }
  return { app, id, root, child, run, adopt, combine, show, state, before, agentId }
}

function start(r: RunSummary): CodeStart { return { taskId: r.taskId, runId: r.id, tree: r.revision! } }

test('单份代码被采用不等于交回：父交付未含选定文件只能算阶段成果，交回联调树才成立', async t => {
  const { app, id, root, child, run, adopt, combine, agentId, show } = await lab(t)
  const a = await child('a')
  await adopt(a, ['a'])
  const candidate = await combine('test -f a && test ! -f excluded')
  assert.equal(candidate.verification.code, 0)
  const stage = await run(id)
  const changes = (await app.request(`/runs/${stage.id}/report`)).changes
  assert.notEqual(stage.revision, candidate.tree)
  assert.ok(!changes?.files.includes('a'))
  assert.match(stage.overall!.gaps.join('；'), /联调/)
  const job = await app.request(root + '/runs', { agentId, requestId: 'pin', candidateId: candidate.id })
  const final = await waitRun(app, job.id, r => r.status === 'succeeded', 45000)
  assert.equal(final.revision, candidate.tree)
  assert.equal(show(candidate, 'a'), 'one')
  assert.deepEqual(final.overall!.gaps, [])
})

test('取消、改写再改回原文不复活旧采用；新候选只含仍有效的文件，旧树和依据不变', async t => {
  const { app, root, id, child, adopt, combine, show, agentId } = await lab(t, '附加样本')
  const a = await child('a')
  const base = await adopt(a, ['a'])
  const input = { runId: a.id, requirement: '附加样本', decision: 'part', paths: ['excluded'], content: '附加数据', purpose: '对照', evidence: a.output }
  const old = await app.request(root + '/child-review', input)
  const original = await combine('test -f excluded')
  assert.ok(original.files.includes('excluded'))
  let decision = 0
  for (const text of ['', '新样本', '附加样本']) {
    ;({ decision } = await app.request(root + '/requirements', { key: `${id}:1`, decision, text }))
    const next = await combine()
    assert.deepEqual(next.files, ['a'])
    assert.deepEqual(next.reviewIds, [base.id])
  }
  const task = (await app.request('/tasks') as Task[]).find(task => task.id === id)!
  assert.match(task.overall!.reviews.find(r => r.id === old.id)!.needsReview!, /要求/)
  assert.deepEqual(task.candidates!.find(c => c.id === original.id)!.reviewIds, [base.id, old.id])
  assert.ok(show(original, 'excluded'))
  const delivery = await app.request(root + '/runs', { agentId, candidateId: original.id, requestId: 'old' })
  const report = await waitRun(app, delivery.id, r => r.status === 'succeeded', 45000)
  assert.match(report.overall!.gaps.join('；'), /要求/)
  const fresh = await app.request(root + '/child-review', input)
  assert.deepEqual((await combine()).reviewIds, [base.id, fresh.id])
})

test('乙从甲接续，即使先采用乙也必须核实前置文件，再从共同起点仅应用一次', async t => {
  const { app, child, adopt, combine, show } = await lab(t)
  const a = await child('a')
  const b = await child('dependent', start(a))
  const changes = (await app.request(`/runs/${b.id}/report`)).changes
  assert.equal(changes.base, a.revision)
  assert.deepEqual(changes.files, ['a'])
  await adopt(b)
  assert.match((await combine()).problem, new RegExp('前置.*' + a.id))
  await adopt(a, ['common'])
  assert.match((await combine()).problem, /前置.*excluded/)
  await adopt(a)
  const merged = await combine()
  assert.equal(merged.base, (await app.request(`/runs/${a.id}/report`)).changes.base)
  assert.equal(show(merged, 'common'), 'FIRST\nmiddle\nlast\n')
  assert.equal(show(merged, 'a'), 'one then two')
  assert.deepEqual(merged.inputs.map((i: { runId: string }) => i.runId), [a.id, b.id])
})

for (const recover of [false, true]) test(`${recover ? '投递前失败后重试：' : ''}步骤接续覆盖建档起点时也必须显式采用前置交付，不能把乙的基准当共同起点`, async t => {
  const { app, root, child, agentId, adopt, combine, show } = await lab(t)
  const a = await child('a')
  const other = await child('b')
  const { id: target } = await app.request(root + '/children', { goal: '组合实验 dependent', startFrom: start(other) })
  const history = join(app.dir, 'development', a.id)
  if (recover) renameSync(history, history + '.saved')
  await app.request(root + '/dependencies', { requestId: 'step', agentId, target, step: '接续', action: '从甲修改',
    inputs: [{ source: a.taskId, kind: 'version', runId: a.id }] })
  const tasks: Task[] = await app.request('/tasks')
  const next = tasks.find(t => t.id === target)!.runs[0]
  if (recover) {
    const failed = await waitRun(app, next.id, r => r.status === 'failed')
    assert.equal(failed.promptDeliveryState, 'unsent')
    renameSync(history + '.saved', history)
  }
  const run = recover ? await app.request(`/runs/${next.id}/retry`, { requestId: 'recover' }) : next
  const b = await waitRun(app, run.id, r => r.status === 'succeeded', 45000)
  assert.notEqual(b.sessionId, a.sessionId)
  assert.equal((await app.request(`/runs/${b.id}/report`)).changes.base, a.revision)
  await adopt(b)
  assert.match((await combine()).problem, new RegExp('前置.*' + a.id))
  await adopt(a)
  const joint = await combine()
  assert.equal(joint.base, (await app.request(`/runs/${a.id}/report`)).changes.base)
  assert.equal(show(joint, 'a'), 'one then two')
})

test('从父任务实际交回的候选再开发，仍按候选原始采用范围验证前置，不把父交付当另一份补丁', async t => {
  const { app, root, child, agentId, adopt, combine, show } = await lab(t)
  const a = await child('a')
  await adopt(a, ['a'])
  const first = await combine('test -f a')
  const job = await app.request(root + '/runs', { agentId, requestId: 'first', candidateId: first.id })
  const parent = await waitRun(app, job.id, r => r.status === 'succeeded', 45000)
  const b = await child('dependent', start(parent))
  await adopt(b)
  const joint = await combine()
  assert.equal(joint.base, first.base, joint.problem)
  assert.equal(show(joint, 'a'), 'one then two')
  assert.deepEqual(joint.files, ['a'])
})

test('同路径换资源后，已建子任务不能把旧候选作为新根的输入', { timeout: 60000 }, async t => {
  const { app, root, child, adopt, combine, agentId } = await lab(t)
  await adopt(await child('a'), ['a'])
  const original = await combine()
  const { request } = app
  const input = { goal: '组合实验 dependent', startCandidateId: original.id }
  const { id } = await request(root + '/children', input)
  await request('/projects/1/resources', { id: 1, revision: 1, remove: true })
  renameSync(app.project, app.project + '-old')
  mkdirSync(app.project)
  git(app.project, 'init', '-q')
  await request('/projects/1/resources', { path: app.project })
  await assert.rejects(request(`/tasks/${id}/runs`, { agentId, requestId: 'resume' }), /候选|资源/)
  await assert.rejects(request(root + '/children', input), /候选|资源/)
  const task = (await request('/tasks')).find((r: Task) => r.id === id)
  assert.equal(task.startDetached, true)
  assert.deepEqual(task.runs, [])
})

test('重启后从部分采用的指定候选接续，保留依赖，但不夹带未选文件或漂移到新选择', async t => {
  const { app, root, child, adopt, combine, show, agentId } = await lab(t)
  const a = await child('a')
  await adopt(a, ['a'])
  const original = await combine()
  await adopt(a)
  await combine()
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const { request } = next
  const { id } = await request(root + '/children', { goal: '组合实验 dependent', startCandidateId: original.id })
  const run = await request(`/tasks/${id}/runs`, { agentId, requestId: 'resume' })
  const b = await waitRun(next, run.id, r => r.status === 'succeeded', 45000)
  const delta = (await request(`/runs/${b.id}/report`)).changes
  assert.equal(delta.base, original.tree)
  assert.equal(show(delta, 'a'), 'one then two')
  const input = { decision: 'part', purpose: '接续', content: '修改', evidence: '差异', requirement: '核实组合行为' }
  await request(root + '/child-review', { ...input, runId: b.id, paths: ['a'] })
  await request(root + '/child-review', { ...input, runId: a.id, paths: ['common'] })
  assert.match((await request(root + '/candidates', {})).problem, /前置.*a/)
  await request(root + '/child-review', { ...input, runId: a.id, paths: ['a'] })
  const result = await request(root + '/candidates', {})
  assert.deepEqual(result.files, ['a'])
  assert.equal(show(result, 'a'), 'one then two')
})

test('部分采用文件变目录的子路径时，不得隐式删除未选的原文件', async t => {
  const { child, adopt, combine, show } = await lab(t)
  const source = await child('directory')
  await adopt(source, ['online/page'])
  const partial = await combine()
  assert.equal(partial.tree, undefined)
  assert.match(partial.problem, /online/)
  await adopt(source)
  assert.equal(show(await combine(), 'online/page'), 'child')
})

test('文本、删除和二进制冲突留下可定位的记录，不覆盖原交付或候选；修正后重新组合', async t => {
  const { app, root, child, adopt, combine, show, state, before, run } = await lab(t)
  const [left, right] = await Promise.all([child('left'), child('right')])
  await adopt(left)
  const prior = await combine()
  await adopt(right)
  const conflict = await combine()
  assert.match(conflict.problem, /冲突/)
  for (const file of ['common', 'online', 'image.bin']) assert.ok(conflict.problem.includes(file), conflict.problem)
  assert.equal(conflict.tree, undefined)
  const history = (await app.request('/tasks')).find((t: { id: number }) => root === `/tasks/${t.id}`).candidates
  assert.deepEqual(history[0].inputs.map((i: CodeStart) => i.tree).sort(), [left.revision, right.revision].sort())
  assert.equal(history[0].problem, conflict.problem)
  assert.equal(history[1].tree, prior.tree)
  assert.equal(show(prior, 'common'), 'LEFT\nmiddle\nlast\n')
  assert.equal(show((await app.request(`/runs/${right.id}/report`)).changes, 'online'), 'modified')
  const fixed = await run(right.taskId, right.id)
  await adopt(fixed)
  const result = await combine()
  assert.equal(show(result, 'common'), 'LEFT\nmiddle\nRIGHT\n')
  assert.deepEqual(await state(), before)
})

test('工作台：两项单测成功但联合失败；复验指定树、实际差异和文档，意见变化不挪用旧证据', async t => {
  const { app, root, id, child, adopt, run, combine, show } = await lab(t)
  const [a, b] = await Promise.all([child('inquiry'), child('feedback')])
  const command = 'node check.cjs'
  await adopt(a)
  const first = await combine(command)
  assert.equal(first.verification.code, 0)
  assert.match(first.verification.output, /追问派发修改 0/)
  const omit = { runId: a.id, decision: 'replace', requirement: '核实组合行为', evidence: '单独核对意见' }
  await app.request(root + '/child-review', omit)
  await adopt(b)
  const second = await combine(command)
  assert.equal(second.verification.code, 0)
  assert.match(second.verification.output, /正式意见回应 1/)
  await adopt(a)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 360, height: 760 } })
  page.setDefaultTimeout(10000)
  await page.goto(`${app.url}/#desk/${id}`)
  const panel = page.getByRole('region', { name: '整体候选' })
  const integrate = async () => {
    await panel.getByLabel('联调命令').fill(command)
    const response = page.waitForResponse(r => r.url().endsWith('/candidates'), { timeout: 40000 })
    await panel.getByRole('button', { name: '集成已采用文件' }).click()
    return (await response).json()
  }
  const failed = await integrate()
  assert.equal(failed.verification.code, 1)
  await panel.getByText(/联调失败.*修正/).waitFor()
  assert.match(await panel.innerText(), /追问派发修改 1/)
  const revised = await run(b.taskId, b.id)
  await adopt(revised)
  await page.reload()
  await panel.getByText(/尚未整合/).first().waitFor()
  const fixed = await integrate()
  assert.equal(fixed.verification.code, 0)
  assert.match(fixed.verification.output, /追问派发修改 0[\s\S]*正式意见回应 1/)
  assert.deepEqual(fixed.files, ['docs/rules.md','feedback.cjs','inquiry.cjs'])
  assert.match(show(fixed,'feedback.cjs'), /!== 'feedback'/)
  assert.doesNotMatch(show(failed,'feedback.cjs'), /!== 'feedback'/)
  await panel.getByText(/联调通过/).first().waitFor()
  await panel.getByRole('button', { name: '查看实际差异' }).click()
  await panel.getByText(/\+追问只讨论/).waitFor()
  assert.ok((await panel.innerText()).includes(a.revision!))
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await app.request(root + '/board', { requestId: 'extra', kind: 'decision', text: '新增手机核对' })
  await page.reload()
  await panel.getByText(/要求已变化/).waitFor()
  assert.ok((await panel.innerText()).includes(fixed.tree))
})

test('负责人在同一次父任务推进中按真实联调失败安排修正、重新采用、核对文档并交回通过的树', async t => {
  const { app, root, id, child, adopt, agentId, show } = await lab(t)
  const [a, b] = await Promise.all([child('inquiry'), child('feedback')])
  await adopt(a)
  await adopt(b)
  const team = await app.request(root + '/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const job = await app.request(root + '/runs', { requestId: 'owner', agentId, transferId: team.teamChanges[0].id })
  const run = await waitRun(app, job.id, r => r.status === 'succeeded', 75000)
  const tasks: Task[] = await app.request('/tasks')
  const parent = tasks.find(t => t.id === id)!
  const [passed, failed] = parent.candidates!
  assert.equal(failed?.verification?.code, 1)
  const revision = tasks.find(t => t.id === b.taskId)!.runs[0]
  assert.equal(revision.sourceRunId, b.id)
  assert.match(revision.question!, /追问派发修改 1/)
  assert.equal(passed.verification?.code, 0)
  assert.equal(run.overall?.candidateId, passed.id)
  assert.equal(run.revision, passed.tree)
  assert.deepEqual(run.overall?.gaps, [])
  assert.equal(run.overall?.checks[0].documents?.[0].verifiedTree, run.revision)
  const report = await app.request(`/runs/${run.id}/report`)
  assert.equal(show(report.changes, 'docs/rules.md'), '追问只讨论')
  assert.deepEqual(report.changes.files, ['docs/rules.md','feedback.cjs','inquiry.cjs'])
  const follow = await app.request(root + '/children', { goal: '继续复验', startFrom: start(run) })
  assert.ok(follow.id)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 360, height: 760 } })
  page.setDefaultTimeout(8000)
  await page.goto(`${app.url}/#desk/${id}/${run.id}`)
  const basis = page.getByRole('region', { name: '本次交付依据' })
  assert.match(await basis.innerText(), /联调通过[\s\S]*追问派发修改 0[\s\S]*正式意见回应 1/)
  await page.getByRole('button', { name: '验收任务', exact: true }).click()
  await page.getByRole('button', { name: '确认验收', exact: true }).click()
  await page.getByRole('button', { name: '重新打开', exact: true }).waitFor()
  const accepted: Task[] = await app.request('/tasks')
  assert.deepEqual(accepted.flatMap(t => t.acceptances.map(a => a.revision)), [passed.tree])
})

test('指定候选在投递前缺失，补回后重试仍交回原树和采用依据，不跟随新选择', async t => {
  const { app, root, child, adopt, combine, agentId } = await lab(t)
  const a = await child('a')
  await adopt(a, ['a'])
  const first = await combine('test ! -f excluded')
  const store = join(app.dir, 'development', first.id)
  renameSync(store, store + '.saved')
  const blocked = await app.request(root + '/runs', { requestId: 'old', agentId, candidateId: first.id })
  const failed = await waitRun(app, blocked.id, r => r.status === 'failed')
  assert.equal(failed.promptDeliveryState, 'unsent')
  await adopt(a)
  const newer = await combine('test -f excluded')
  assert.notEqual(newer.tree, first.tree)
  renameSync(store + '.saved', store)
  const { id } = await app.request(`/runs/${blocked.id}/retry`, { requestId: 'retry' })
  const run = await waitRun(app, id, r => r.status === 'succeeded', 45000)
  assert.equal(run.revision, first.tree)
  assert.equal(run.overall?.candidateId, first.id)
  assert.deepEqual(run.overall?.reviewIds, first.reviewIds)
  assert.deepEqual((await app.request(`/runs/${id}/report`)).changes.files, ['a'])
})

test('本人从工作台指定旧候选交回，由父任务真实执行交付；只验收所选版，可再从其起点建子任务', async t => {
  const { app, id, root, child, adopt, combine, show, agentId } = await lab(t)
  const a = await child('a')
  await adopt(a, ['a'])
  const first = await combine('test -f a && test ! -f excluded && touch verification-only')
  await adopt(a)
  const second = await combine('test -f excluded')
  assert.notEqual(first.tree, second.tree)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  await page.goto(`${app.url}/#desk/${id}`)
  const panel = page.getByRole('region', { name: '整体候选' })
  assert.equal(await panel.getByLabel('集成记录').inputValue(), second.id)
  const latest = await combine('test -f common')
  await panel.locator(`option[value="${latest.id}"]`).waitFor({ state: 'attached' })
  assert.equal(await panel.getByLabel('集成记录').inputValue(), second.id)
  await panel.getByLabel('集成记录').selectOption(first.id)
  await panel.getByLabel('交付人').selectOption(String(agentId))
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const response = page.waitForResponse(r => r.url().endsWith(root + '/runs'))
  await button('交回此候选').click()
  const { id: runId } = await (await response).json()
  const delivery = await waitRun(app, runId, r => r.status === 'succeeded', 45000)
  assert.equal(delivery.revision, first.tree)
  assert.ok(delivery.deliveryCommit)
  const changes = (await app.request(`/runs/${runId}/report`)).changes
  assert.deepEqual(changes.files, ['a'])
  assert.equal(show(changes, 'a'), 'one')
  assert.equal(git(join(app.dir,'development',changes.root), 'rev-parse', `refs/deliveries/${runId}^{tree}`).trim(), first.tree)
  await page.goto(`${app.url}/#desk/${id}/${runId}`)
  const basis = page.getByRole('region', { name: '本次交付依据' })
  await basis.getByText(/联调通过/).waitFor()
  assert.ok((await basis.innerText()).includes(first.tree))
  assert.doesNotMatch(await basis.innerText(), /阶段成果|采用文件：.*excluded/)
  await button('验收任务').click()
  await button('确认验收').click()
  await button('重新打开').waitFor()
  const tasks: Task[] = await app.request('/tasks')
  assert.deepEqual(tasks.flatMap(t => t.acceptances.map(a => [a.runId, a.revision])), [[runId, first.tree]])
  await button('新建子任务').click()
  const form = page.getByRole('dialog')
  await form.getByLabel('目标').fill('从已核对的候选接续')
  await form.getByLabel('代码起点').selectOption(first.id)
  await button('创建子任务').click()
  await page.getByRole('link').filter({ hasText: '从已核对的候选接续' }).first().click()
  await page.getByText(new RegExp('候选起点.*' + first.tree)).first().waitFor()
})

test('隔离合成同一起点的两份交付，仅包含采用文件，宿主、服务和本地远端不变', async t => {
  const { app, child, adopt, combine, show, state, before } = await lab(t)
  const [a, b] = await Promise.all([child('a'), child('b')])
  const left = (await app.request(`/runs/${a.id}/report`)).changes
  assert.deepEqual(left.files, ['a','common','excluded'])
  await adopt(a, ['a','common'])
  await adopt(b)
  const candidate = await combine()
  assert.equal(candidate.base, left.base)
  assert.equal(show(candidate, 'common'), 'FIRST\nmiddle\nLAST\n')
  assert.equal(show(candidate, 'a'), 'one')
  assert.equal(show(candidate, 'b'), 'two')
  assert.equal(git(join(app.dir,'development',candidate.root), 'diff', '--name-only', candidate.base, candidate.tree), 'a\nb\ncommon\n')
  assert.deepEqual(await state(), before)
})
