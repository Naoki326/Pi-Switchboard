import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { launch, prepare, waitRun } from './fixture.ts'
import { packages, sample } from './artifact-catalog-fixture.ts'

test('独立工作不扫描项目，打开正文不扫描、不请求插件', { timeout: 60000 }, async t => {
  const app = await launch(undefined, { preload: new URL('./artifact-scan-probe.mjs', import.meta.url) })
  t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const { projectId, agentId } = await prepare(app)
  packages(app.project, [sample('first'), sample('second')])
  const log = join(app.dir, 'catalog-events')
  const count = (name: string) => readFileSync(log, 'utf8').split('\n').filter(e => e === name).length
  for (const project of [projectId, undefined]) {
    writeFileSync(log, '')
    const task = await app.request('/tasks', { projectId: project, goal: '目录隔离回环' })
    const run = await app.request(`/tasks/${task.id}/runs`, { agentId, requestId: crypto.randomUUID() })
    await waitRun(app, run.id, r => r.status === 'succeeded', 30000)
    const path = `/runs/${run.id}/artifact/views`
    assert.equal((await app.request(path)).views.length, project ? 2 : 0)
    assert.equal(count('views'), 1)
    assert.equal(count('scan') > 0, !!project)
    assert.equal(count('tree') > 0, !!project)
    const scans = count('scan'), trees = count('tree')
    writeFileSync(log, '')
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    const requests: string[] = []
    page.on('request', r => requests.push(new URL(r.url()).pathname))
    await page.goto(`${app.url}/#desk/${task.id}/${run.id}`)
    await page.locator('.art-site').getByRole('button', { name: '打开阅览器' }).click()
    await page.getByRole('dialog', { name: '成果阅览器' }).getByText('目录隔离正文', { exact: true }).first().waitFor()
    await page.close()
    assert.ok(requests.includes(`/api/runs/${run.id}/report`))
    assert.ok(count('report') > 0)
    assert.deepEqual(requests.filter(path => /\/views|artifact-views|main\.js/.test(path)), [])
    assert.deepEqual([count('scan'), count('tree'), count('views')], [0, 0, 0])
    t.diagnostic(JSON.stringify({ browser: browser.version(), project: !!project, scans, trees, reports: count('report'), requests: requests.length, views: count('views'), readerScans: count('scan') }))
  }
})
