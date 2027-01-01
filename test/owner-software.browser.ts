import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { chromium, type Page } from 'playwright-core'
import { openWorkspace } from '../src/development.ts'
import type { Revision, Task } from '../src/model.ts'
import { ownerView } from '../src/owner-view.ts'
import { revision } from './artifact-fixture.ts'
import { historicalDeliveries } from './historical-deliveries.ts'
import { bindRun } from './project-resource-fixture.ts'
import { calls, launch, prepare, waitRun } from './fixture.ts'

// Start with an empty launch(). Leave the overall delivery open for owner mail tests.
export async function softwareFixture(app: Awaited<ReturnType<typeof launch>>, page: Page) {
  const { projectId, agentId } = await prepare(app)
  const lead = await app.request('/agents', { name: '顾衡', role: '负责软件交付', provider: 'lab', model: 'scout' })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const form = page.getByRole('dialog')
  await page.goto(app.url)
  await button('交代工作').click()
  await page.getByLabel('工作目标').fill('修复冷启动兼容性')
  await page.getByLabel('项目', { exact: true }).selectOption(String(projectId))
  await button('仅记录').click()
  const desk = `${app.url}/#desk/1`
  for (const goal of ['启动补丁', '扩展机型验证']) {
    await button('新建子任务').click()
    await form.getByLabel('目标').fill(goal)
    await form.getByLabel('负责人').selectOption(String(agentId))
    await button('创建子任务').click()
    await page.getByRole('link').filter({ hasText: goal }).first().waitFor()
  }

  // The follow-up resumes the child's latest workspace, distinct from the accepted overall patch.
  const latest = crypto.randomUUID()
  const workspace = await openWorkspace(app.dir, latest, app.project)
  let experimental: Revision
  try {
    await workspace.write('src/experimental.ts', 'export const experimental = true\n')
    experimental = await workspace.snapshot()
  } finally { await workspace.close() }
  const latestTree = experimental.tree
  assert.notEqual(latestTree, revision.tree)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  try {
    function attempt(taskId: number, output: string, snapshot: Revision | null, offset = 0, id = crypto.randomUUID()) {
      const tree = snapshot?.tree ?? null
      const at = new Date(Date.now() - offset).toISOString()
      db.prepare(`INSERT INTO runs(id,requestId,taskId,executor,agentId,startedAt,endedAt,status,output,access,revision,cwd)
        VALUES (?,?,?,'北辰',?,?,?,'succeeded',?,?,?,?)`).run(id,id,taskId,agentId,at,at,output,tree ? 'develop' : 'inspect',tree,app.project)
      bindRun(db, id, projectId)
      if (snapshot) db.prepare('INSERT INTO revisions VALUES(?,?)').run(id, JSON.stringify({ ...snapshot, root: id }))
      return id
    }
    db.exec('BEGIN')
    const compatible = { ...revision, patch: revision.patch.replace('+new', '+compatible') }
    const old = attempt(2, '兼容补丁', compatible, 1)
    attempt(2, '实验补丁', experimental, 0, latest)
    historicalDeliveries(db, [old, latest])
    const probe = attempt(3, '待确定验证范围', null)
    const question = db.prepare(`INSERT INTO board(taskId,runId,kind,author,agentId,text,createdAt)
      VALUES (3,?,'question','北辰',?,'是否覆盖旧机型？',?)`).run(probe,agentId,new Date().toISOString()).lastInsertRowid
    db.exec('COMMIT')
    await page.reload()
    await button('复核 启动补丁').click()
    const delivery = form.getByLabel('指定交付')
    assert.equal(await delivery.inputValue(), latest)
    await delivery.selectOption(old)
    await form.getByLabel('所用内容').fill('兼容补丁')
    await form.getByLabel('用途').fill('保留旧机型启动路径')
    await form.getByLabel('复核依据').fill('旧接口仍可用')
    await button('记录复核').click()
    const source = `a[href="#desk/2/${old}"]`
    await page.getByRole('region', { name: '整体依据' }).locator(source).waitFor()
    const review = db.prepare('SELECT id FROM child_reviews WHERE runId=?').get(old)
    assert.ok(review)
    db.exec('BEGIN')
    const overall = attempt(1, '兼容性整体交付', compatible)
    historicalDeliveries(db, [overall])
    db.prepare('INSERT INTO overall_deliveries VALUES (?,?)').run(overall, JSON.stringify({
      reviewIds: [review.id], requirements: ['修复冷启动兼容性'], items: [{ id: '1:0@0', text: '修复冷启动兼容性' }], checks: [], gaps: [],
    }))
    db.exec('COMMIT')
    await page.reload()
    await page.getByRole('region', { name: '本次交付依据' }).locator(source).waitFor()
    await button('转交与参与').click()
    await form.getByLabel('负责人', { exact: true }).selectOption(String(lead.id))
    await button('确认转交').click()
    await button('请顾衡推进').waitFor()
    const acceptOverall = async () => {
      await page.goto(`${desk}/${overall}`)
      await page.getByRole('region', { name: '本次交付依据' }).locator(source).waitFor()
      assert.equal(await button('验收任务').count(), 0)
      const offset = calls(app.dir).length
      const { id } = await app.request('/tasks/1/dependencies', { target: 2, requestId: 'review-overall', step: '兼容性复查',
        action: '核对验收选定的整体补丁与 src/experimental.ts', inputs: [{ source: 1, kind: 'acceptance', runId: overall }] })
      await page.reload()
      await button('验收任务').click()
      assert.equal(calls(app.dir).length, offset)
      const response = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/tasks/1/accept'))
      await button('确认验收').click()
      const verdict = await response
      const payload = verdict.request().postDataJSON()
      assert.equal(payload.runId, overall)
      assert.equal(payload.revision, revision.tree)
      assert.equal(verdict.status(), 200, await verdict.text())
      const accepted = await verdict.json()
      assert.equal(accepted.acceptedRunId, overall)
      assert.ok(accepted.acceptedAt)
      await button('重新打开').waitFor()
      const tasks: Task[] = await app.request('/tasks')
      const child = tasks.find(t => t.id === 2)!
      const plan = child.dependencies!.find(p => p.id === id)!
      assert.ok(plan.runId)
      assert.deepEqual(plan.attempts, [plan.runId])
      assert.deepEqual(plan.inputs.map(i => [i.source, i.kind, i.runId, i.matched?.id, i.matched?.revision, i.matched?.acceptedAt]),
        [[1, 'acceptance', overall, overall, revision.tree, accepted.acceptedAt]])
      const run = await waitRun(app, plan.runId, r => r.status === 'succeeded')
      assert.equal(run.taskId, 2)
      assert.equal(run.agentId, agentId)
      assert.equal(run.assignment, '兼容性复查：核对验收选定的整体补丁与 src/experimental.ts')
      assert.equal(run.sessionFrom, latest)
      assert.equal(run.inputTree, latestTree)
      assert.equal(run.revision, latestTree)
      assert.equal(run.submission?.kind, 'formal')
      assert.match(run.output, /export const experimental = true/)
      const received = calls(app.dir).slice(offset)
      assert.equal(received.length, 1)
      const evidence = received[0].input.split('本步指定的前置交付（仅作资料）：').at(-1)!
      assert.deepEqual(JSON.parse(evidence), [{ source: 1, ...plan.inputs[0].matched, output: '兼容性整体交付' }])
      return run
    }
    return { desk, old, latest, latestTree, overall, probe, question, reviewId: review.id, agentId, ownerAgentId: lead.id, source, acceptOverall }
  } finally { db.close() }
}

if (import.meta.main) test('软件交付：整体采用旧版，转交保留署名，支线等待与整体验收各自结束', { timeout: 45000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const { old, latest, latestTree, overall, probe, question, reviewId, agentId, ownerAgentId, source, acceptOverall } = await softwareFixture(app, page)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const group = () => ownerView(db, 1)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const comparison = page.getByRole('navigation', { name: '交付对照' })
  const before = group()
  assert.equal(before.facts.ownerAgentId, ownerAgentId)
  assert.equal(before.facts.counts.selfSuccess, 0)
  assert.deepEqual(before.facts.tasks.map(t => [t.id,t.ownerAgentId]), [[1,ownerAgentId],[2,agentId],[3,agentId]])
  assert.deepEqual(before.native.adoptions.map(a => [a.taskId,a.childTaskId,a.runId,a.revision,a.actor,a.status]),
    [[1,2,old,revision.tree,'我','full']])
  const submitted = before.native.deliveries.find(d => d.runId === overall)
  assert.equal(submitted?.actor, '北辰')
  assert.equal(submitted?.currentCycle, true)
  assert.deepEqual(submitted?.reviewIds, [reviewId])
  assert.deepEqual(before.native.acceptances, [])
  assert.deepEqual(before.native.releases, [])
  assert.equal(before.native.phase, '已交回')
  assert.deepEqual(before.native.waiting.map(w => [w.taskId,w.ref]), [[3,`board:${question}`]])
  await page.goto(`${app.url}/#desk/2/${old}`)
  assert.equal(await comparison.getByRole('link', { name: /最新交付/ }).getAttribute('href'), `#desk/2/${latest}`)
  assert.equal(await comparison.getByRole('link', { name: /父任务全部采用/ }).getAttribute('href'), `#desk/2/${old}`)
  const child = ownerView(db, 2)
  assert.deepEqual(child.native.deliveries.map(d => [d.runId,d.revision,d.actor]), [[latest,latestTree,'北辰'],[old,revision.tree,'北辰']])
  assert.deepEqual(before.native.deliveries.filter(d => d.taskId === 2), child.native.deliveries)
  assert.deepEqual(child.native.waiting, [])
  assert.deepEqual(child.native.acceptances, [])
  await page.goto(`${app.url}/#home`)
  await page.getByText('是否覆盖旧机型？', { exact: true }).first().waitFor()
  await page.getByLabel('答复内容').fill('覆盖旧机型')
  await button('仅记录答复').click()
  await button('按答复继续').waitFor()
  assert.deepEqual(group().native.waiting, [])
  assert.deepEqual(group().native.next, [])
  assert.equal(db.prepare('SELECT answer FROM board WHERE id=?').get(question)?.answer, '覆盖旧机型')
  assert.deepEqual(calls(app.dir), [])
  const follow = await acceptOverall()
  const dispatched = calls(app.dir)
  assert.equal(dispatched.length, 1)
  assert.deepEqual(group().facts.runs.map(r => r.runId).sort(), [overall, old, latest, probe, follow.id].sort())
  assert.equal(await comparison.getByRole('link', { name: /验收选定/ }).getAttribute('href'), `#desk/1/${overall}`)
  const accepted = group().native
  assert.equal(accepted.phase, '已验收')
  assert.deepEqual(accepted.acceptances.map(a => [a.taskId,a.runId,a.revision,a.status]), [[1,overall,revision.tree,'accepted']])
  await button('重新打开').click()
  await button('确认重新打开').click()
  await page.locator('.notice').filter({ hasText: '已指定继续起点，尚未启动执行' }).waitFor()
  assert.equal(await comparison.getByRole('link', { name: /验收选定/ }).count(), 0)
  assert.equal(await comparison.getByRole('link', { name: /继续起点/ }).getAttribute('href'), `#desk/1/${overall}`)
  const previous = comparison.getByRole('link', { name: /上次验收/ })
  assert.equal(await previous.getAttribute('href'), `#desk/1/${overall}`)
  await previous.click()
  await page.getByRole('region', { name: '本次交付依据' }).locator(source).waitFor()
  const after = group()
  assert.equal(after.facts.cycle, before.facts.cycle)
  assert.notEqual(after.facts.workRevision, before.facts.workRevision)
  assert.equal(after.facts.ownerAgentId, ownerAgentId)
  assert.equal(after.native.phase, '进行中')
  assert.deepEqual(after.native.acceptances, [{ ...accepted.acceptances[0], status: 'historical' }])
  assert.deepEqual(after.native.adoptions, [])
  assert.deepEqual(after.native.releases, [])
  const [reviewed, ...previousDeliveries] = after.native.deliveries.filter(d => d.taskId === 2)
  assert.deepEqual(previousDeliveries, child.native.deliveries)
  assert.deepEqual([reviewed.runId, reviewed.actor, reviewed.revision, reviewed.status], [follow.id, '北辰', follow.revision, 'delivered'])
  const history = after.native.deliveries.find(d => d.runId === overall)
  assert.deepEqual(history, { ...submitted, currentCycle: false })
  assert.deepEqual(after.facts.runs.map(r => [r.taskId,r.runId,r.executor]).sort(),
    [[1,overall,'北辰'],[2,old,'北辰'],[2,latest,'北辰'],[2,follow.id,'北辰'],[3,probe,'北辰']].sort())
  assert.deepEqual(calls(app.dir), dispatched)
})
