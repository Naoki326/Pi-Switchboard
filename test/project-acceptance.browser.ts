import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium } from 'playwright-core'
import { launch, waitRun } from './fixture.ts'
import { legacyProjects } from './project-resource-fixture.ts'
import { historyFixture, privateHistory } from './version-fixture.ts'

for (const scenario of ['替换', '移走', '只讨论']) test(`网页重开旧验收，${scenario}`, { timeout: 35000 }, async t => {
  const first = await launch()
  const { taskId, projectId, selected, latest, agentId } = await historyFixture(first).finally(first.close)
  const file = join(first.dir, 'board.sqlite')
  legacyProjects(file)
  const old = new DatabaseSync(file)
  old.prepare('UPDATE tasks SET acceptedRunId=? WHERE id=?').run(selected.runId, taskId)
  old.prepare('UPDATE acceptances SET runId=?,revision=? WHERE taskId=?').run(selected.runId, selected.tree, taskId)
  old.close()
  if (scenario === '替换') {
    renameSync(first.project, first.project + '-old')
    renameSync(first.second, first.project)
    writeFileSync(join(first.project, 'private.txt'), '新根私有文件')
  }
  const app = await launch(first.dir)
  t.after(app.close)
  const discussion = scenario === '只讨论'
  if (discussion) await app.request(`/projects/${projectId}/resources`, { path: app.second })
  if (scenario === '移走') renameSync(app.project, app.project + '-gone')
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: scenario === '移走' ? 360 : 1360, height: 860 } })
  page.setDefaultTimeout(5000)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const directory = process.env.PROJECT_SHOTS ?? '.scratch/screens'
  mkdirSync(directory, { recursive: true })
  const shot = (step: string) => page.screenshot({ path: join(directory, `legacy-${scenario}-${step}.png`) })
  await page.goto(`${app.url}/#desk/${taskId}`)
  await button('重新打开').click()
  await button('确认重新打开').click()
  await button('按当前范围委派').click()
  if (discussion) await page.getByLabel('本次执行资源').selectOption({ label: '只讨论，不使用目录' })
  const runs = `/tasks/${taskId}/runs`
  const invalid = { agentId, projectId, requestId: 'wrong-version', inspectAcceptedRunId: latest.runId }
  await assert.rejects(app.request(runs, invalid))
  await assert.rejects(app.request(runs, { ...invalid, inspectAcceptedRunId: selected.runId, resource: { id: projectId, revision: 1 } }))
  const notice = await page.locator('dialog').innerText()
  await shot('委派')
  const pending = page.waitForResponse(r => r.url().endsWith(`/tasks/${taskId}/runs`) && r.request().method() === 'POST')
  await button('委派工作').click()
  const response = await pending
  console.log(scenario, response.request().postDataJSON(), response.status())
  if (!response.ok()) {
    await page.locator('dialog [role=alert]').waitFor()
    await shot('拒绝')
    assert.fail(await response.text())
  }
  const { id } = await response.json()
  const run = await waitRun(app, id, r => r.status === 'succeeded')
  const request = JSON.parse(readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n')[0])
  const tools = request.tools.map((tool: { function: { name: string } }) => tool.function.name)
  console.log(scenario, { access: run.access, input: run.inputTree, expected: discussion ? null : selected.tree, tools })
  await shot('结果')
  assert.equal(run.cwd, null)
  assert.equal(run.resourceId, null)
  assert.equal(run.access, discussion ? null : 'inspect')
  assert.equal(run.inputTree, discussion ? null : selected.tree)
  assert.equal(tools.includes('read'), !discussion)
  assert.ok(!tools.some((name: string) => ['write', 'edit', 'bash'].includes(name)))
  if (discussion) {
    assert.equal(response.request().postDataJSON().resource, null)
    assert.ok(!existsSync(join(app.dir, 'development', id)))
  } else {
    const payload = response.request().postDataJSON()
    assert.equal(payload.inspectAcceptedRunId, selected.runId)
    await assert.rejects(app.request(runs, { ...payload, inspectAcceptedRunId: undefined, resource: null }))
    assert.match(notice, /只读/)
    assert.doesNotMatch(notice, /可修改文件/)
    const history = privateHistory(app.dir, id)
    assert.equal(history.blob(selected.tree, 'src/start.ts').toString(), 'chosen\n')
    assert.doesNotMatch(history.history('ls-tree', selected.tree), /private.txt/)
  }
})
