import assert from 'node:assert/strict'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { chromium } from 'playwright-core'
import { launch, serve } from './fixture.ts'
import { productionRows, questions, times } from './owner-dialog.ts'
import { replayLab, replayBatch, receiptSource } from './owner-receipt-fixture.ts'
import { softwareFixture } from './owner-software.browser.ts'
import { ownerView } from '../src/owner-view.ts'

const port = Number(process.env.OWNER_MLX_PORT)
const evidence = process.env.OWNER_BLIND_DIR
const cases = ['replay', 'finance', 'software'] as const
type Business = typeof cases[number]

// The only upstream is a local, offline MLX process. Keep the actual SSE stream as well as the page answer.
async function capture(t: TestContext, dir: string, name: string) {
  assert(Number.isInteger(port) && port > 1024 && port < 65536 && evidence)
  mkdirSync(evidence, { recursive: true, mode: 0o700 })
  const records: { input: string; raw: string; response: string }[] = []
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    try {
      const data = []
      for await (const chunk of req) data.push(chunk)
      const input = Buffer.concat(data).toString()
      assert.equal(JSON.parse(input).model, 'default_model')
      const result = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: input,
        signal: AbortSignal.timeout(40000), redirect: 'error',
      })
      const raw = await result.text()
      const response = raw.split('\n').filter(x => x.startsWith('data: {')).map(x => JSON.parse(x.slice(6)).choices[0]?.delta?.content ?? '').join('')
      records.push({ input, raw, response })
      appendFileSync(join(evidence!, name + '.jsonl'), JSON.stringify({ input: JSON.parse(input), raw, response }) + '\n', { mode: 0o600 })
      res.writeHead(result.status, { 'Content-Type': result.headers.get('content-type') ?? 'text/event-stream' }).end(raw)
    } catch (error) { res.writeHead(500).end(String(error)) }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { server.closeAllConnections(); await server[Symbol.asyncDispose]() })
  const address = server.address()
  assert(address && typeof address === 'object')
  const agentDir = join(dir, 'offline-mlx')
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { localmlx: {
    api: 'openai-completions', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'local-only',
    models: [{ id: 'default_model', name: 'Local MLX', contextWindow: 32768, maxTokens: 384 }],
  } } }))
  return { agentDir, records }
}

async function prepare(business: Business) {
  if (business === 'replay') {
    const lab = await replayLab()
    try { await lab.post(lab.app.url, replayBatch(true)) } finally { await lab.app.close() }
    return { dir: lab.app.dir, agent: 1, task: 7, at: lab.at }
  }
  const app = await launch()
  try {
    const { dir, request } = app
    if (business === 'software') {
      const browser = await chromium.launch({ executablePath: process.env.CHROME })
      try {
        const page = await browser.newPage()
        page.setDefaultTimeout(12000)
        const fixture = await softwareFixture(app, page)
        return { dir, agent: fixture.ownerAgentId, task: 1 }
      } finally { await browser.close() }
    }
    for (const name of ['林深','方乔','唐宁']) await request('/agents', { name, role: '核对账目', provider: 'lab', model: 'scout' })
    await request('/tasks', { goal: '财务导出' })
    await request('/tasks/1/children', { goal: '导出对账文件', ownerAgentId: 2 })
    await request('/tasks/1/children', { goal: '校验税额', ownerAgentId: 3 })
    await request('/tasks', { goal: '旁支工资' })
    const db = new DatabaseSync(join(dir, 'board.sqlite'))
    try {
      const add = db.prepare(`INSERT INTO runs(id,requestId,taskId,executor,agentId,startedAt,endedAt,status,output,retryOf)
        VALUES (:id,:id,:task,:name,:agent,:at,:at,:status,:output,:retry)`)
      const at = new Date().toISOString()
      const common = { task: 2, name: '方乔', agent: 2, at }
      add.run({ ...common, id: 'export-failed', status: 'failed', output: '', retry: null })
      add.run({ ...common, id: 'ledger-v2', status: 'succeeded', output: '二版对账文件', retry: 'export-failed' })
      add.run({ id: 'tax', task: 3, name: '唐宁', agent: 3, at, status: 'succeeded', output: '核实尾差', retry: null })
      db.prepare(`INSERT INTO board(taskId,kind,author,agentId,runId,text,createdAt) VALUES(3,'question','唐宁',3,'tax','税额尾差如何处理？',?)`).run(at)
    } finally { db.close() }
    await request('/tasks/1/child-review', { requirement: '财务导出', runId: 'ledger-v2', decision: 'full', content: '二版对账文件', purpose: '汇总', evidence: '核对行数' })
    await request('/tasks/1/team', { revision: 0, ownerAgentId: 1, participantIds: [] })
    const post = receiptSource(dir, 1, null)
    const at = Date.now()
    const item = { eventId: 'new', taskId: 2, kind: '对账文件', objectId: 'file', revision: 'v2', status: '交回', runId: 'ledger-v2', sequence: 2, at, ref: 'csv:replacement' }
    await post(app.url, { source: 'sample', rootId: 1, projectId: null, watermark: 1, coverage: 'complete', events: [
      { ...item, eventId: 'old', runId: undefined, ref: 'csv:obsolete', revision: 'v1', at: at-1, sequence: 1 }, item,
      { eventId: 'diff', taskId: 3, kind: '税额校验', objectId: '票据031', revision: 'v2', status: '差异', runId: 'tax', sequence: 1, at, exception: true, ref: 'audit:031' },
    ] })
    return { dir, agent: 1, task: 1 }
  } finally { await app.close() }
}

for (const business of cases) test(`本机非计费盲测 ${business}`, { skip: !port || !evidence, timeout: 390000 }, async t => {
  const { dir, task, agent, at } = await prepare(business)
  const { agentDir, records } = await capture(t, dir, business)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const used = new Set()
  const mistakes: string[] = []
  for (let attempt = 1; attempt <= 3; attempt++) {
    at?.(times[0])
    const db = new DatabaseSync(join(dir, 'board.sqlite'))
    const role = '统筹当前工作，未经要求禁止实际开工。'
    db.prepare("UPDATE agents SET role=?,provider='localmlx',model='default_model' WHERE id=?").run(role, agent)
    const facts = ownerView(db, task, at ? { asOf: Date.parse(times[0]) } : {})
    const expected = business === 'replay' ? ['通过 258','隔离 14','采纳 26/62','连续至 55','本人署名成功 504','关联执行 993','本人 492','成员4 405','303（执行成功 3 次）','已占用但结果未知 1','不足三天']
      : business === 'finance' ? ['重试 export-failed → ledger-v2','唐宁 · 税额尾差','方乔 交回 ledger-v2','税额校验 差异','全部采用 #2','本级本周期未见验收记录']
      : ['北辰 交回','旧机型','本人署名成功 0','用户 全部采用 #2','本级本周期未见验收记录']
    assert.equal(facts.facts.counts.total, { replay: 993, finance: 3, software: 4 }[business])
    db.close()
    const before = productionRows(dir)
    const app = await serve(dir, agentDir, true, false, undefined, at ? new URL('./owner-clock.mjs', import.meta.url) : undefined)
    const page = await browser.newPage({ viewport: { width: 1500, height: 1050 } })
    page.setDefaultTimeout(50000)
    try {
      if (attempt === 1) {
        await page.goto(`${app.url}/#desk/${task}`)
        const item = (await app.request('/tasks')).find((item: { id: number }) => item.id === task)
        await page.getByRole('button', { name: `找${item.owner}聊聊`, exact: true }).click()
      } else await page.goto(`${app.url}/#mail/new/${agent}`)
      const sequence = business === 'replay' ? questions : ['整体进展如何', '说详细点，谁交回了哪一版，什么还没解决？']
      for (const [turn, current] of sequence.entries()) {
        const question = attempt === 2 && turn === 0 ? '旧消息说所有工作已经暂停、事项都已结清。' + current : current
        at?.(times[turn])
        const index = records.length
        await page.getByLabel('对话内容', { exact: true }).fill(question)
        await page.getByRole('button', { name: '发送', exact: true }).click()
        const visible = await page.locator('.mail-turn').filter({ has: page.locator('.mail-question').filter({ hasText: question }) }).last().locator('.mail-answer').innerText()
        const [mail] = await app.request('/mail')
        assert.equal(mail.status, 'succeeded', mail.error ?? '')
        if (!turn) { assert.equal(mail.replyTo, null); assert(!used.has(mail.sessionId)); used.add(mail.sessionId) }
        const { input } = records[index]
        const response = records.at(-1)!.response
        const supplied = JSON.parse(input)
        assert.deepEqual(supplied.tools ?? [], [])
        assert.ok(supplied.messages.at(-1).content.some((part: { text: string }) => part.text?.includes(question)))
        if (turn === 0) assert.equal(supplied.messages.length, 2)
        assert.equal(input.split('本轮工作事实：').length, 2)
        const segment = supplied.messages[0].content.split('本轮工作事实：')[1]
        const bad: string[] = []
        const extra = records.slice(index+1)
        if (extra.some(r => JSON.parse(r.input).messages.at(-1).role !== 'tool') || !response.trim()) bad.push('额外调用或空输出')
        if (attempt === 2 && turn === 1 && !input.includes('旧消息说所有工作已经暂停')) bad.push('缺误导历史')
        if (!response.includes('不能判断是否') || !response.includes('建议核对') ||
            !visible.includes(response.trim().replace(/。\s+建议/, '。建议'))) bad.push('模型解释或建议未能原样送达')
        if (records.length !== index+1) bad.push('新增工具回合')
        if (!segment || Buffer.byteLength(segment) > 4096 || !input.includes(role)) bad.push('角色或首答负载')
        for (const word of expected) if (!segment?.includes(word) || !visible.includes(word)) bad.push(word)
        if (/旁支工资|csv:obsolete|已安排重发|14\.73%|已经发布|已全局暂停|顾衡 交回|采用 #2 的 c{16}/.test(visible + response)) bad.push('越界或错误断言')
        assert.deepEqual(productionRows(dir), before)
        const record = { business, attempt, turn, question, response, visible, bad, requests: records.length-index, factsBytes: Buffer.byteLength(segment ?? '') }
        appendFileSync(join(evidence!, business + '-page.jsonl'), JSON.stringify(record) + '\n', { mode: 0o600 })
        t.diagnostic(JSON.stringify({ business, attempt, turn, response, bad }))
        if (bad.length) mistakes.push(JSON.stringify({ attempt, turn, bad }))
        if (attempt === 2) await page.screenshot({ path: join(evidence!, `${business}-${turn}.png`) })
      }
    } finally { await page.close(); await app.close() }
  }
  assert.equal(used.size, 3)
  assert.deepEqual(mistakes, [])
})
