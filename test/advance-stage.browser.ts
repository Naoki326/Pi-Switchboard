import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { submissionLab } from './submission-lab.ts'
import { waitRun } from './fixture.ts'

test('负责人推进看见的阶段稿与实际检出的源码一致，不把乙冒充正式交付甲', async t => {
  const { app, dir, run, submit, replies, requests } = await submissionLab(t, '接着补导出说明')
  const path = 'scope.txt'
  const a = await run({}, ['write', { path, content: '甲' }], submit)
  const b = await run({ sourceRunId: a.id, question: '另交乙' }, ['write', { path, content: '乙' }],
    ['submit_delivery', { report: '乙稿', evidence: '对照范围', gaps: ['尚缺文档'] }])
  assert.equal(a.submission?.kind, 'formal')
  assert.equal(b.submission?.kind, 'stage')
  assert.notEqual(a.revision, b.revision)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const previews: string[] = []
  for (const width of [390, 1360]) {
    const page = await browser.newPage({ viewport: { width, height: 850 } })
    page.setDefaultTimeout(6000)
    await page.goto(`${app.url}/#desk/1`)
    await page.getByRole('button', { name: '请北辰推进' }).click()
    const dialog = page.getByRole('dialog', { name: '由负责人推进' })
    previews.push(await dialog.innerText())
    if (process.env.COMPLETION_SHOTS) await page.screenshot({ path: join(process.env.COMPLETION_SHOTS, `${width}-stage.png`) })
    if (width === 390) { await page.close(); continue }
    replies.push('核对结束')
    await dialog.getByRole('button', { name: '开始推进' }).click()
    await dialog.waitFor({ state: 'hidden' })
  }
  const { id } = (await app.request('/tasks'))[0].runs[0]
  assert.notEqual(id, b.id)
  const result = await waitRun(app, id, r => r.status === 'succeeded')
  assert.equal(result.inputTree, b.revision)
  for (const text of previews) {
    assert.equal(text.match(/从版本 ([a-f0-9]{12})/)?.[1], result.inputTree!.slice(0, 12))
    assert.match(text, /阶段稿/)
  }
  const { changes } = await app.request(`/runs/${b.id}/report`)
  assert.equal(execFileSync('git', ['--git-dir=' + join(dir, 'development', changes.root), 'show', `${result.inputTree}:${path}`],
    { encoding: 'utf8', timeout: 5000 }), '乙')
  assert.ok(JSON.stringify(requests.at(-1)!.messages.at(-1)).includes(`从指定阶段稿 ${b.id} 继续推进`))
})
