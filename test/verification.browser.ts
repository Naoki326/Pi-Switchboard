import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { chromium } from 'playwright-core'
import type { Task } from '../src/model.ts'
import { historicalDeliveries } from './historical-deliveries.ts'
import { launch, prepare, waitRun } from './fixture.ts'

// Supply only the external repair and release receipts. Never switch a real service.
async function repair(t: TestContext) {
  let app = await launch()
  t.after(() => app.close())
  const { agentId, projectId } = await prepare(app)
  const request = (path: string, data?: object) => app.request(path,data)
  await request('/tasks', { goal: '沿用指定版本继续', projectId })
  await request('/tasks/1/children', { goal: '修复版本识别', ownerAgentId: agentId })
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  const now = new Date().toISOString()
  const runId = crypto.randomUUID()
  const revision = 'b'.repeat(40)
  db.prepare(`INSERT INTO runs(id,requestId,taskId,executor,agentId,startedAt,endedAt,status,output,revision,cwd,access)
    VALUES (?,?,2,'北辰',?,?,?,'succeeded','修复已交回',?,?,'develop')`).run(runId,runId,agentId,now,now,revision,app.project)
  historicalDeliveries(db, [runId])
  const releaseId = crypto.randomUUID()
  db.prepare(`INSERT INTO releases(id,requestId,runId,revision,status,message,updatedAt)
    VALUES (?,?,?,?,'succeeded','已上线',?)`).run(releaseId,releaseId,runId,revision,now)
  db.close()
  const parent = async () => (await request('/tasks') as Task[]).find(task => task.id === 1)!
  const manage = (body: object) => request('/tasks/1/dependencies',body)
  return { parent, manage, agentId, runId, releaseId, request, get app() { return app },
    async restart() { await app.close(); app = await launch(app.dir) } }
}

test('上线只提供核查条件，失败、重启和无关回报不解阻；指定阻塞核查通过才接续一次', async t => {
  const f = await repair(t)
  const order = { target: 1, agentId: f.agentId, step: '继续开发', action: '从原交付补充', requestId: 'one',
    inputs: [{ kind: 'verification', source: 2, runId: f.runId, condition: '原版本能否检出' }] }
  const { id } = await f.manage(order)
  const check = { op: 'verify', planId: id, inputIndex: 0, releaseId: f.releaseId, passed: false,
    evidence: '检出报错 E42', next: '核对归属记录' }
  await f.manage(check)
  const other = await f.manage({ ...order, requestId: 'withdrawn' })
  await f.manage({ op: 'withdraw', planId: other.id })
  await assert.rejects(f.manage({ ...check, planId: other.id, passed: true }), /仍有效/)
  await f.restart()
  await f.request('/tasks/2/board', { kind: 'note', text: '已上线，检查通过', requestId: 'unrelated' })
  await assert.rejects(f.manage({ ...check, passed: true, releaseId: 'another' }), /上线/)
  const unrelated = await f.request('/tasks/2/runs', { agentId: f.agentId, requestId: 'unrelated delivery', collaborate: false })
  await waitRun(f.app, unrelated.id, r => r.status === 'succeeded', 40000)
  const blocked = await f.parent()
  assert.deepEqual(blocked.runs, [])
  const input = blocked.dependencies![0].inputs[0]
  assert.equal(input.condition, '原版本能否检出')
  assert.equal(input.matched, undefined)
  assert.equal(input.checks?.[0].evidence, '检出报错 E42')
  await f.manage({ ...check, passed: true, evidence: '检出成功，核对树一致' })
  const next = (await f.parent()).runs[0]
  assert.match(next.assignment!, /继续开发：从原交付补充/)
  await waitRun(f.app, next.id, r => r.status === 'succeeded', 40000)
  await f.restart()
  const resumed = await f.parent()
  assert.equal(resumed.runs.length, 1)
  assert.equal(resumed.dependencies![0].runId, resumed.runs[0].id)
  assert.equal(resumed.dependencies![0].inputs[0].checks?.length, 2)
})

test('负责人用原接续工具交回现场核查依据，不把执行成功当成解除阻塞', async t => {
  const f = await repair(t)
  const team = await f.request('/tasks/1/team', { revision: 0, ownerAgentId: f.agentId, participantIds: [] })
  await f.manage({ target: 1, step: '继续开发', action: '从原交付补充', requestId: 'owner',
    inputs: [{ kind: 'verification', source: 2, runId: f.runId, condition: '原版本能否检出' }] })
  await f.request('/tasks/1/board', { kind: 'note', text: '接续演练：核查原阻塞', requestId: 'note' })
  const run = await f.request('/tasks/1/runs', { agentId: f.agentId, transferId: team.teamChanges[0].id,
    collaborate: true, autonomous: true, requestId: 'verify' })
  const result = await waitRun(f.app, run.id, r => r.status === 'succeeded', 40000)
  const parent = await f.parent()
  const input = parent.dependencies![0].inputs[0]
  assert.equal(input.checks?.[0].origin, run.id, result.output)
  assert.equal(input.checks?.[0].evidence, '原交付检出错误 E42')
  assert.equal(input.matched, undefined)
  assert.equal(parent.runs.length, 1)
})

for (const width of [1360,360]) test(`在工作台从修复上线核查到解阻 · ${width}`, async t => {
  const f = await repair(t)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: 800 }, hasTouch: width === 360 })
  page.setDefaultTimeout(6000)
  const go = (route: string) => page.goto(`${f.app.url}/#${route}`)
  const fit = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await go('desk/1')
  await page.getByRole('button', { name: '安排接续' }).click()
  const form = page.getByRole('dialog')
  await form.getByLabel('接续工作').selectOption('1')
  await form.getByLabel('步骤名称').fill('补充开发')
  await form.getByLabel('等待条件').selectOption('verification')
  await form.getByLabel('指定交付').selectOption(f.runId)
  await form.getByLabel('原阻塞条件').fill('原交付可检出')
  await form.getByLabel('接续执行者').selectOption(String(f.agentId))
  await form.getByLabel('满足后做什么').fill('继续原版本开发')
  await form.getByRole('button', { name: '保存安排' }).click()
  const section = page.getByRole('region', { name: '等待与接续' })
  const capture = async (state: string) => {
    if (process.env.WAIT_EVIDENCE) await section.screenshot({ path: join(process.env.WAIT_EVIDENCE, `guild-${width}-${state}.png`) })
  }
  await section.getByText(/已上线.*待现场核查/).waitFor()
  await capture('released')
  await section.getByLabel('核查依据').fill('检出仍失败 E42')
  await section.getByLabel('仍受阻时的下一步').fill('核对归属记录')
  await section.getByRole('button', { name: '仍受阻' }).click()
  await section.getByText(/仍受阻.*检出仍失败 E42/).waitFor()
  await capture('blocked')
  await fit()
  await go('home')
  const family = page.locator('#families')
  assert.match(await family.innerText(), /原交付可检出.*仍受阻.*核对归属记录/)
  assert.equal(await page.locator('nav b').count(), 0)
  assert.equal((await f.parent()).runs.length, 0)
  await fit()
  await go('desk/1')
  await section.getByLabel('核查依据').fill('已检出原交付，树一致')
  await section.getByRole('button', { name: '核查通过' }).click()
  await section.getByText(/条件满足/).waitFor()
  await capture('resumed')
  assert.equal((await f.parent()).runs.length, 1)
  assert.match(await section.innerText(), /检出仍失败 E42[\s\S]*已检出原交付/)
  await fit()
})
