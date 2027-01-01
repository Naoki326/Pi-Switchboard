import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { waitRun } from './fixture.ts'
import { submissionLab } from './submission-lab.ts'

for (const width of [1360, 390]) test(`单条意见从阶段稿补齐，再从退回版按原号修订 · ${width}px`, async t => {
  const { app, run, submit, projectId, ownerChangeId, replies } = await submissionLab(t, '导出规则')
  const path = 'docs/export.md', excerpt = '只导出已筛选行'
  const original = await run({}, ['write', { path, content: '全部导出' }], submit)
  const stage = await run({ sourceRunId: original.id, question: '写清筛选范围', review: { ownerChangeId, projectId, revision: original.revision } },
    ['write', { path, content: excerpt }], ['record_documentation', { decision: '保留筛选', scope: '导出', documents: [{ path, excerpt }] }],
    ['write', { path, content: '导出结果' }], ['deliver_feedback', { kind: 'revision', evidence: '尚缺摘录' }])
  assert.equal(stage.submission?.kind, 'stage')
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: 860 }, hasTouch: width === 390 })
  page.setDefaultTimeout(5000)
  const form = page.getByRole('dialog', { name: '提出意见' })
  async function repair(runId: string, rejected: boolean) {
    await page.goto(`${app.url}/#desk/1/${runId}`)
    const action = page.getByRole('button', { name: rejected ? '按原意见返修' : '补齐剩余项', exact: true })
    await action.click()
    await form.getByText(rejected ? /退回/ : /摘录不符/).first().waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (process.env.FEEDBACK_SHOTS) await page.screenshot({ path: join(process.env.FEEDBACK_SHOTS, `${width}-${rejected ? 'rejected' : 'stage'}.png`) })
    replies.push(['write', { path, content: excerpt + (rejected ? '，保留标题' : '') }],
      ['deliver_feedback', { kind: 'revision', evidence: '已核对筛选结果' }])
    if (rejected) replies.push(['complete_task', { conclusion: '范围和标题已核对' }])
    replies.push('已交回')
    const receipt = page.waitForResponse('**/api/tasks/1/runs')
    await form.getByRole('button', { name: '确认启动补充' }).click()
    const response = await receipt
    assert.ok(response.ok(), await response.text())
    const { id } = await response.json()
    await form.getByRole('button', { name: '完成', exact: true }).click()
    const result = await waitRun(app, id, r => r.status === 'succeeded')
    assert.equal(result.sourceRunId, runId)
    assert.equal(result.feedback?.id, stage.id)
    assert.equal(result.submission?.kind, 'formal')
    return result
  }
  const full = await repair(stage.id, false)
  await app.request('/tasks/1/reject', { runId: full.id, revision: full.revision, reason: '未说明标题保留' })
  await page.reload()
  const fixed = await repair(full.id, true)
  assert.equal(fixed.completion?.runId, fixed.id)
})
