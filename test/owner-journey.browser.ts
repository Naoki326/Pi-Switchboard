import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { chromium } from 'playwright-core'
import { revision } from './artifact-fixture.ts'
import { historicalDeliveries } from './historical-deliveries.ts'
import { launch } from './fixture.ts'
import { ownerDialog, productionRows, requestCount } from './owner-dialog.ts'
import { receiptSource } from './owner-receipt-fixture.ts'
import { softwareFixture } from './owner-software.browser.ts'

type App = Awaited<ReturnType<typeof launch>>
type Expected = { present: string[]; absent: RegExp; waiting: string[] }

async function member(t: TestContext, app: App, taskId: number, agentId: number, desk = false) {
  const { page, send, task } = await ownerDialog(t, app, taskId)
  assert.equal(task.ownerAgentId, agentId)
  if (!desk) await page.goto(`${app.url}/#mail/new/${agentId}`)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const tables = [...Object.keys(productionRows(app.dir)), 'outcome_batches', 'separate_acceptance', 'overall_deliveries', 'task_dependencies']
  const snapshot = () => Object.fromEntries(tables.map(name => [name, db.prepare(`SELECT * FROM ${name}`).all()]))
  let replyTo: number | null = null
  return async (question: string, expected: Expected) => {
    const before = snapshot()
    const offset = requestCount(app.dir)
    const { letter, visible } = await send(question)
    assert.equal(letter.agentId, agentId)
    assert.equal(letter.context?.taskId, desk && replyTo === null ? taskId : undefined)
    assert.equal(letter.replyTo, replyTo)
    assert.equal(letter.work, undefined)
    replyTo = letter.id
    assert.deepEqual(snapshot(), before, '私聊不得新增或改写工作记录')

    // Inspect the one new request, not filtered calls or a previous answer in the conversation.
    const rows = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n').slice(offset)
    assert.equal(rows.length, 1, '只允许本轮信件的首请求')
    assert.doesNotMatch(rows[0], /旁支工资|payroll-private/)
    assert.equal(rows[0].split('本轮工作事实：').length, 2)
    const { messages, tools } = JSON.parse(rows[0])
    assert.deepEqual(tools.map((t: { function: { name: string } }) => t.function.name), ['read_work_records','read_owner_evidence'])
    assert.equal(messages.at(-1).role, 'user')
    assert.ok(JSON.stringify(messages.at(-1).content).includes(question))
    assert.equal(messages[0].role, 'system')
    const raw = messages[0].content.split('本轮工作事实：')[1]
    assert.ok(raw && Buffer.byteLength(raw) <= 4096)
    const { sections, footer }: { sections: [string, string][]; footer: string } = JSON.parse(raw)
    const facts = sections.map(([, text]) => text).join('\n')
    const blockers = sections.filter(([key]) => key === '阻塞').map(([, text]) => text)
    assert.deepEqual(blockers.toSorted(), expected.waiting.toSorted())
    assert.deepEqual(facts.match(/工作台等待 \d+ 项/g), [`工作台等待 ${expected.waiting.length} 项`])
    assert.equal(visible, '仅模拟接收，不代作判断。')
    assert.equal(visible, letter.answer)
    for (const value of expected.present) assert.ok(facts.includes(value), `请求缺少 ${value}\n${facts}`)
    assert.doesNotMatch(facts, expected.absent)
    assert.doesNotMatch(facts, /模拟邮件回复|仅模拟接收|已安排重发|已经发布|已上线|编审|配音|第56项布局|旁支工资|payroll-private/)
    const stored = db.prepare('SELECT taskId,reading FROM owner_answers WHERE mailId=?').get(letter.id)
    assert.equal(stored?.taskId, taskId)
    const { version } = JSON.parse(String(stored.reading))
    assert.ok(footer.includes(version.slice(0, 12)))
    assert.ok(!visible.includes(footer))
    return facts
  }
}

test('财务导出：失败后重试，替换对账文件，校验差异与采用、验收分开', { timeout: 60000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const goal = '财务导出'
  for (const name of ['林深', '方乔', '唐宁']) await request('/agents', { name, role: '核对账目', provider: 'lab', model: 'scout' })
  await request('/tasks', { goal })
  await request('/tasks/1/children', { goal: '导出对账文件', ownerAgentId: 2 })
  await request('/tasks/1/children', { goal: '校验税额', ownerAgentId: 3 })
  await request('/tasks', { goal: '旁支工资' })
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const run = db.prepare(`INSERT INTO runs(id,requestId,taskId,executor,agentId,startedAt,endedAt,status,output,retryOf)
    VALUES (:id,:id,:task,:name,:agent,:at,:at,:status,:output,:retry)`)
  const now = new Date().toISOString()
  const exportRun = { task: 2, name: '方乔', agent: 2, at: now }
  run.run({ ...exportRun, id: 'export-failed', status: 'failed', output: '', retry: null })
  run.run({ ...exportRun, id: 'ledger-v2', status: 'succeeded', output: '二版对账文件', retry: 'export-failed' })
  run.run({ id: 'tax', at: now, task: 3, name: '唐宁', agent: 3, status: 'succeeded', output: '税额待核实', retry: null })
  const question = db.prepare(`INSERT INTO board(taskId,kind,author,agentId,runId,text,createdAt)
    VALUES(3,'question','唐宁',3,'tax','税额尾差如何处理？',?)`).run(now).lastInsertRowid
  run.run({ id: 'payroll-private', at: now, task: 4, name: '林深', agent: 1, status: 'succeeded', output: '旁支工资.csv', retry: null })
  historicalDeliveries(db, ['ledger-v2', 'payroll-private'])
  const review = await request('/tasks/1/child-review', { requirement: goal, runId: 'ledger-v2', decision: 'full',
    content: '二版对账文件', purpose: '汇总', evidence: '核对字段与行数' })
  await request('/tasks/1/team', { revision: 0, ownerAgentId: 1, participantIds: [] })
  const ask = await member(t, app, 1, 1)
  const adopted = ['财务导出', '负责人 成员 #1', '#2 方乔 交回 ledger-v2',
    `全部采用 #2 的 ledger-v2（review:${review.id}）`, '本级未见上线凭据']
  const taxQuestion = `#3 问题 #${question} 待答复，提问人：唐宁 · 税额尾差如何处理？（board:${question}）。`
  const ledgerReview = '#2 按约定等待单独验收（run:ledger-v2）。'
  const pending = [...adopted, '本级待推进', '未记录人工验收，不据此推断完成', '尚无已登记安排']
  const initial = [...pending, '业务凭据未接入', '当前例外 未知']
  await ask('整体进展如何', { present: initial, waiting: [taxQuestion],
    absent: /当前例外 0|本级已验收|执行失败，待跟进|对账文件 交回|单独验收/ })
  const child = await member(t, app, 2, 2)
  const submitted = ['负责人 成员 #2', '#2 方乔 交回 ledger-v2', '方乔（本人） 执行过']
  await child('导出对账文件进展如何？', { present: [...submitted, '本级已交回', '未记录人工验收'], waiting: [],
    absent: /单独验收|本级已验收|税额|唐宁/ })
  await request('/tasks/2/separate-acceptance', { workRevision: 0, required: true })
  await ask('现在有哪些阻塞？', { present: initial, waiting: [taxQuestion, ledgerReview],
    absent: /当前例外 0|本级已验收|执行失败，待跟进|对账文件 交回/ })

  const post = receiptSource(app.dir, 1, null)
  const at = Date.now()
  const file = { eventId: 'replacement', kind: '对账文件', objectId: 'ledger', revision: 'v2', status: '交回',
    taskId: 2, actorId: 2, runId: 'ledger-v2', ref: 'csv:replacement', sequence: 2, at }
  const diff = { eventId: 'difference', kind: '税额校验', objectId: '票据031', revision: 'v2', status: '差异',
    taskId: 3, actorId: 3, runId: 'tax', ref: 'audit:031', exception: true, sequence: 1, at }
  const batch = { source: 'sample', rootId: 1, projectId: null, coverage: 'complete' as const, watermark: 2, events: [file, diff] }
  assert.equal((await post(app.url, batch)).inserted, 2)
  assert.equal((await post(app.url, batch)).inserted, 0)
  const late = await post(app.url, { ...batch, watermark: 1, events: [{ ...file, eventId: 'original', revision: 'v1',
    runId: undefined, ref: 'csv:obsolete', sequence: 1, at: at - 1 }] })
  assert.equal(late.inserted, 1, '旧版确已入库，不能因未送达而误判替换生效')
  const current = ['对账文件 交回 1', 'sample v2，末笔 csv:replacement', '总量未核实']
  const before = await ask('说详细点，谁交了文件，失败后怎样了，谁在等什么？', {
    present: [...pending, ...current, '当前例外 1', '税额校验 差异 1 项：票据031'], waiting: [taxQuestion, ledgerReview],
    absent: /业务凭据未接入|本级已验收|sample v1|csv:obsolete|执行失败，待跟进|已安排自动重试/ })
  assert.match(before, /唐宁 · 税额尾差/)
  assert.match(before, /方乔 交回 ledger-v2/)
  await child('导出对账文件进展如何，验收了吗？', {
    present: [...submitted, ...current, '本级待你选择', '未记录人工验收，不据此推断完成'], waiting: [ledgerReview],
    absent: /税额|唐宁|sample v1|csv:obsolete|本级已验收/ })

  await request(`/board/${question}/answer`, { text: '按逐票舍入处理', resume: false })
  await ask('答复后还剩哪些待办？', { present: [...pending, ...current, '当前例外 1', '税额校验 差异 1 项：票据031'],
    waiting: [ledgerReview], absent: /待答复|本级已验收|sample v1|csv:obsolete/ })
  await post(app.url, { ...batch, watermark: 3, events: [{ ...diff, eventId: 'corrected', sequence: 2,
    status: '通过', exception: false, at: Date.now() }] })
  const checked = [...pending, ...current, '税额校验 通过 1', '当前例外 0']
  await ask('校验通过后还有哪些待办？', { present: checked, waiting: [ledgerReview],
    absent: /本级已验收|税额校验 差异|待答复|sample v1|csv:obsolete/ })
  await request('/tasks/2/accept', { runId: 'ledger-v2' })
  await child('那现在呢，验收了吗？', {
    present: [...submitted, ...current, '工作修订 0 · 本级已验收', '本级已验收 ledger-v2'], waiting: [],
    absent: /税额|唐宁|sample v1|csv:obsolete|未记录人工验收|等待单独验收/ })
  await ask('那现在呢，整体有什么变化？', { present: checked, waiting: [],
    absent: /本级已验收|税额校验 差异|待答复|等待单独验收|sample v1|csv:obsolete/ })
  run.run({ id: 'summary-v2', at: new Date().toISOString(), task: 1, name: '林深', agent: 1, status: 'succeeded', output: '财务汇总', retry: null })
  historicalDeliveries(db, ['summary-v2'])
  await request('/tasks/1/accept', { runId: 'summary-v2' })
  await ask('整体交付验收了吗？', { waiting: [], present: ['工作修订 0 · 本级已验收', '本级已验收 summary-v2', '#1 林深 交回 summary-v2', '林深（本人） 执行过',
    '#2 方乔 交回 ledger-v2', '全部采用 #2 的 ledger-v2', ...current, '当前例外 0'],
    absent: /未记录人工验收|本级已验收 ledger-v2|税额校验 差异|待答复|sample v1|csv:obsolete/ })
})

test('软件交付：转交后顾衡收到北辰原署名和旧版选择，重开不沿用旧修订验收', { timeout: 60000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  const { ownerAgentId, reviewId, question, latestTree, overall, acceptOverall } = await softwareFixture(app, page)
  const old = revision.tree.slice(0, 16), latest = latestTree.slice(0, 16)
  const common = ['修复冷启动兼容性', `负责人 成员 #${ownerAgentId}`,
    `#2 北辰 交回 ${latest}`, '业务凭据未接入', '本级未见上线凭据']
  const original = [...common, `#2 北辰 交回 ${old}`, '工作修订 0', '本级已交回', '未记录人工验收，不据此推断完成', `#1 北辰 交回 ${old}`,
    `全部采用 #2 的 ${old}…（review:${reviewId}）`]
  const waiting = [`#3 问题 #${question} 待答复，提问人：北辰 · 是否覆盖旧机型？（board:${question}）。`]
  const absent = new RegExp(`顾衡 交回|顾衡 全部采用|采用 #2 的 ${latest}|本级已验收|历史上线|当前例外 0`)
  const ask = await member(t, app, 1, ownerAgentId, true)
  await ask('整体进展如何', { present: original, absent, waiting })
  const detail = await ask('说详细点，谁交回了哪一版？还有哪些阻塞？', { present: original, absent, waiting })
  assert.match(detail, /旧机型/)
  assert.match(detail, /用户 全部采用/)
  assert.ok(detail.includes(`${old}…（旧版，父项已采用）`))
  assert.ok(detail.includes(`${latest}…（最新交件，未见父项采用）`))

  await app.request(`/board/${question}/answer`, { text: '覆盖旧机型', resume: false })
  const follow = await acceptOverall()
  assert.equal(follow.revision, latestTree)
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  // 复查成为第四份交件。最早的补丁在采用记录中保留原署名，摘要只列最近三份。
  const reviewed = [`#2 北辰 交回 ${latest}…（最新交件，未见父项采用）`, `#2 北辰 交回 ${latest}…（旧版，未见父项采用）`]
  await ask('现在整体交付验收了吗？', { present: [...common, ...reviewed, `本级已验收 ${old}`, '仅列最近三份交件',
    `#1 北辰 交回 ${old}`, `用户 全部采用 #2 的 ${old}…（review:${reviewId}）旧版 · 北辰；最新交回 ${latest}`], waiting: [],
    absent: new RegExp(`本级已验收 ${latest}|采用 #2 的 ${latest}|未记录人工验收|待答复|顾衡 交回`) })
  await click('重新打开')
  await click('确认重新打开')
  await page.locator('.notice').filter({ hasText: '已指定继续起点，尚未启动执行' }).waitFor()
  const reopened = (await app.request('/tasks')).find((task: { id: number }) => task.id === 1)
  assert.notEqual(reopened.workRevision, 0)
  assert.equal(reopened.closedAt, null)
  assert.equal(reopened.startingRunId, overall)
  const fresh = await member(t, app, 1, ownerAgentId, true)
  await fresh('这项工作现在进展如何？', { present: [...common, ...reviewed, `#2 北辰 交回 ${old}`, `工作修订 ${reopened.workRevision}`, '本级进行中', '本级采用 0 项',
    '未记录人工验收，不据此推断完成'], waiting: [], absent: /本级已验收|采用 #2|#1 北辰 交回|待答复|顾衡 交回/ })
})
