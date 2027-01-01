import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Locator } from 'playwright-core'
import type { Task } from '../src/model.ts'
import { serve, temporaryRoot, waitRun } from './fixture.ts'

test('回信指向分工汇合的交付，不换成同工作后交或重开的报告', { timeout: 45000 }, async t => {
  const scope = '请核对两箱的总数'
  const brief = { goal: '两箱的总数',
    projectId: null, ownerAgentId: 1, participantIds: [], consultantIds: [2], mode: 'start' }
  const reports = ['两箱合计 13 + 8 = 21 件。', '甲箱占比约 62%。', '退回 2 件后余 19 件。']
  let disposed = false, dispatched = false, completed = false, submitted = 0
  const lab = createServer(async (req, res) => {
    if (req.method === 'HEAD') return void res.writeHead(204).end()
    const { model, messages } = await json(req) as { model: string; messages: { role: string }[] }
    const id = crypto.randomUUID()
    const call = (name: string, args: object) => ({ tool_calls: [{ index: 0, id: 'call_' + id, type: 'function',
      function: { name, arguments: JSON.stringify(args) } }] })
    function respond() {
      if (model === 'checker') return { content: '乙箱有 8 件。' }
      if (messages.at(-1)?.role === 'tool') {
        if (submitted === 2 && !completed) {
          completed = true
          return call('complete_task', { conclusion: '核对总数与占比' })
        }
        return { content: '已记录。' }
      }
      if (!disposed) {
        disposed = true
        return call('mcp_call', { server: 'pi-switchboard', tool: 'mail_dispose', args: { scope, action: { kind: 'create', reference: 1, brief } } })
      }
      if (!dispatched) {
        dispatched = true
        return call('dispatch_team', { requests: [{ agentId: 2, question: '复核乙箱' }], nextStep: '汇总两箱' })
      }
      return call('submit_delivery', { report: reports[submitted++], evidence: '逐箱核对', gaps: [] })
    }
    const response = respond()
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const chunk = (delta: object, finish_reason: string | null) => res.write('data: ' + JSON.stringify({
      id, model, object: 'chat.completion.chunk', created: 1, choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n')
    chunk({ role: 'assistant', ...response }, null)
    chunk({}, 'tool_calls' in response ? 'tool_calls' : 'stop')
    res.end('data: [DONE]\n\n')
  })
  lab.listen(0, '127.0.0.1')
  await once(lab, 'listening')
  t.after(() => lab[Symbol.asyncDispose]())
  const address = lab.address()
  assert.ok(address && typeof address !== 'string')
  const dir = temporaryRoot('mail-join-'), config = join(dir, 'pi-config')
  mkdirSync(config)
  writeFileSync(join(config, 'models.json'), JSON.stringify({ providers: { lab: { api: 'openai-completions',
    baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'fixture', models: [{ id: 'owner' }, { id: 'checker' }] } } }))
  const app = await serve(dir, config, true)
  t.after(app.close)
  for (const [name, model] of [['青禾', 'owner'], ['白榆', 'checker']]) {
    await app.request('/agents', { name, role: '盘点', provider: 'lab', model })
  }
  const { id } = await app.request('/mail', { agentId: 1, question: scope, requestId: 'stock',
    context: { references: [{ kind: 'clip', excerpt: '甲箱 13 件，乙箱 8 件' }] } })
  await app.request(`/mail/${id}/wake`, {})
  const read = async (): Promise<Task> => (await app.request('/tasks'))[0]
  for (let i = 0; i < 150 && !(await read())?.runs.some(run => run.resumedFrom && run.submission); i++) await delay(80)
  const [letter] = await app.request('/mail')
  const task = await read()
  const joined = task?.runs.find(run => run.resumedFrom === letter.dispositions?.[0].runId)
  assert.ok(joined?.submission?.versions.document, JSON.stringify({ task, letter }))
  const doc = joined.submission.versions.document
  const transferId = joined.transferId
  const another = await app.request(`/tasks/${task.id}/runs`, { requestId: 'percent', agentId: 1, transferId })
  const later = await waitRun(app, another.id, r => r.status === 'succeeded')
  assert.equal(later.workRevision, joined.workRevision)
  assert.ok(later.completion)
  const next = await app.request(`/tasks/${task.id}/continue`, { runId: joined.id, transferId, projectId: null,
    requestId: 'returns', text: '扣除退回的两件', versions: later.completion.versions, workRevision: task.workRevision })
  const reopened = await waitRun(app, next.id, r => r.status === 'succeeded')
  assert.notEqual(reopened.workRevision, joined.workRevision)
  assert.equal(reopened.submission?.kind, 'formal')
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  for (const width of [1440, 390]) {
    const phone = width === 390
    const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 960 }, hasTouch: phone, isMobile: phone })
    page.setDefaultTimeout(5000)
    const press = (target: Locator) => phone ? target.tap() : target.click()
    const topic = `${app.url}/#mail/${id}`
    await page.goto(topic)
    const receipt = page.getByRole('list', { name: '处置回执' })
    await receipt.waitFor()
    if (process.env.MAIL_EVIDENCE) await page.screenshot({ path: join(process.env.MAIL_EVIDENCE, `${width}-join.png`) })
    const link = receipt.getByRole('link', { name: /打开结果/ })
    assert.equal(await link.count(), 1, await receipt.innerText())
    await press(link)
    await page.waitForURL(`${app.url}/#artifacts/${doc.artifactId}/${doc.versionId}`)
    assert.equal(await page.locator('[data-block]').first().innerText(), reports[0])
    if (process.env.MAIL_EVIDENCE) await page.screenshot({ path: join(process.env.MAIL_EVIDENCE, `${width}-joined-report.png`) })
    await press(page.getByRole('button', { name: '回到原话题' }))
    await page.waitForURL(topic)
    await press(receipt.getByRole('link', { name: /工作 #/ }))
    await page.waitForURL(`${app.url}/#desk/${task.id}/${joined.id}`)
    await page.close()
  }
})
