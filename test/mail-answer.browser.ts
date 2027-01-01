import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Locator } from 'playwright-core'
import { Value } from 'typebox/value'
import { disposition } from '../src/mail-disposition.ts'
import type { Mail } from '../src/mail.ts'
import type { Task } from '../src/model.ts'
import { serve, temporaryRoot, waitRun } from './fixture.ts'

test('第二项答复后交付，原回信分别打开两项结果，不串到后来同工作同问题的答复', { timeout: 50000 }, async t => {
  const items = [
    { scope: '请青禾核算甲箱总重，列出算式', goal: '甲箱总重', excerpt: '甲箱有三件，每件两千克' },
    { scope: '请白榆核算乙箱总重，列出算式', goal: '乙箱总重', excerpt: '乙箱有四件' },
  ]
  const call = (name: string, args: object) => ({ name, arguments: JSON.stringify(args) })
  const create = items.map(({ scope, goal, excerpt }, i) => {
    const brief = { goal, projectId: null, ownerAgentId: i + 2, participantIds: [], consultantIds: [], mode: 'start' }
    const action = { kind: 'create', reference: i + 1, brief }
    // Older mail_dispose schemas require these two fields; newer ones extract them from the selected source.
    if (!Value.Check(disposition.action, action)) Object.assign(brief, { context: excerpt, criteria: '列出算式' })
    return call('mcp_call', { server: 'pi-switchboard', tool: 'mail_dispose', args: { scope, action } })
  })
  const ask = call('ask_human', { question: '每件按多少千克计算？' })
  const report = (report: string) => call('submit_delivery', { report, evidence: '件数乘以每件重量', gaps: [] })
  const scripts = new Map([
    ['mail', [...create, null]],
    ['first', [report('甲箱 3 × 2 = 6 千克'), null]],
    ['second', [ask, null, report('乙箱 4 × 5 = 20 千克'), null, ask, null, report('另算 4 × 7 = 28 千克'), null]],
  ])
  const lab = createServer(async (req, res) => {
    if (req.method === 'HEAD') return void res.writeHead(204).end()
    const { model } = await json(req) as { model: string }
    const tool = scripts.get(model)?.shift()
    const id = crypto.randomUUID()
    const delta = tool ? { tool_calls: [{ index: 0, id: 'call_' + id, type: 'function', function: tool }] } : { content: '已记录。' }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (delta: object, finish_reason: string | null) => res.write('data: ' + JSON.stringify({
      id, model, object: 'chat.completion.chunk', created: 1, choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n')
    send({ role: 'assistant', ...delta }, null)
    send({}, tool ? 'tool_calls' : 'stop')
    res.end('data: [DONE]\n\n')
  })
  lab.listen(0, '127.0.0.1')
  await once(lab, 'listening')
  t.after(() => lab[Symbol.asyncDispose]())
  const address = lab.address()
  assert.ok(address && typeof address !== 'string')
  const dir = temporaryRoot('mail-answer-'), config = join(dir, 'pi-config')
  mkdirSync(config)
  writeFileSync(join(config, 'models.json'), JSON.stringify({ providers: { lab: { api: 'openai-completions',
    baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'fixture', models: Array.from(scripts.keys(), id => ({ id })) } } }))
  const app = await serve(dir, config, true)
  t.after(app.close)
  for (const [name, model] of [['顾言', 'mail'], ['青禾', 'first'], ['白榆', 'second']]) {
    await app.request('/agents', { name, role: '盘点', provider: 'lab', model })
  }
  const { id } = await app.request('/mail', { agentId: 1, question: items.map(item => item.scope).join('。'), requestId: 'weights',
    context: { references: items.map(({ excerpt }) => ({ kind: 'clip', excerpt })) } })
  let letter: Mail = await app.request(`/mail/${id}/wake`, {})
  for (let i = 0; i < 150 && (letter.status === 'running' || letter.status === 'queued'); i++) {
    await delay(50)
    letter = (await app.request('/mail'))[0]
  }
  assert.equal(letter.dispositions?.length, 2, JSON.stringify(letter))
  const [a, b] = letter.dispositions!
  const first = await waitRun(app, a.runId!, r => r.status === 'succeeded')
  const asking = await waitRun(app, b.runId!, r => r.status === 'succeeded')
  const task = async () => (await app.request('/tasks') as Task[]).find(t => t.id === b.taskId)!
  const question = (await task()).board.find(e => e.runId === asking.id && e.kind === 'question')!
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const topic = `${app.url}/#mail/${id}`
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
  page.setDefaultTimeout(6000)
  await page.goto(topic)
  const pending = page.getByRole('list', { name: '处置回执' }).getByRole('listitem').nth(1)
  await pending.waitFor()
  assert.equal(await pending.getByRole('link', { name: /打开结果/ }).count(), 0)
  await pending.getByRole('link', { name: /工作 #/ }).click()
  await page.getByLabel('答复内容').fill('每件五千克')
  const posted = page.waitForResponse(r => r.url().endsWith(`/board/${question.id}/answer`))
  await page.getByRole('button', { name: '答复并继续', exact: true }).click()
  const { id: resumed } = await (await posted).json()
  const second = await waitRun(app, resumed, r => r.status === 'succeeded')
  assert.equal(second.replyTo, question.id)
  assert.ok(!second.retryOf && !second.resumedFrom && !second.feedback)
  assert.equal(second.submission?.kind, 'formal')
  await page.close()

  const later = await app.request(`/tasks/${b.taskId}/runs`, { agentId: asking.agentId, requestId: 'other', transferId: asking.transferId })
  await waitRun(app, later.id, r => r.status === 'succeeded')
  const unrelated = (await task()).board.find(e => e.runId === later.id && e.kind === 'question')!
  const next = await app.request(`/board/${unrelated.id}/answer`, { text: '每件七千克', resume: true })
  const other = await waitRun(app, next.id, r => r.status === 'succeeded')
  assert.equal(other.workRevision, second.workRevision)
  assert.equal(other.submission?.kind, 'formal')
  for (const width of [1440, 390]) {
    const phone = width === 390
    const view = await browser.newPage({ viewport: { width, height: phone ? 844 : 960 }, hasTouch: phone, isMobile: phone })
    view.setDefaultTimeout(6000)
    const press = (target: Locator) => phone ? target.tap() : target.click()
    await view.goto(topic)
    const receipts = view.getByRole('list', { name: '处置回执' })
    await receipts.waitFor()
    if (process.env.MAIL_EVIDENCE) await view.screenshot({ path: join(process.env.MAIL_EVIDENCE, `${width}-answer.png`) })
    assert.equal(await receipts.getByRole('link', { name: /打开结果/ }).count(), 2, await receipts.innerText())
    for (const [index, run] of [first, second].entries()) {
      const card = receipts.getByRole('listitem').nth(index)
      assert.equal(await card.getByRole('link', { name: /工作 #/ }).getAttribute('href'), `#desk/${run.taskId}/${run.id}`)
      await press(card.getByRole('link', { name: /打开结果/ }))
      const doc = run.submission!.versions.document!
      await view.waitForURL(`${app.url}/#artifacts/${doc.artifactId}/${doc.versionId}`)
      assert.equal(await view.locator('[data-block]').first().innerText(), index ? '乙箱 4 × 5 = 20 千克' : '甲箱 3 × 2 = 6 千克')
      if (index && process.env.MAIL_EVIDENCE) await view.screenshot({ path: join(process.env.MAIL_EVIDENCE, `${width}-answer-report.png`) })
      await press(view.getByRole('button', { name: '回到原话题' }))
      await view.waitForURL(topic)
    }
    await view.close()
  }
})
