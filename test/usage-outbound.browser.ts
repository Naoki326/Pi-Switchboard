import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { serve, temporaryRoot } from './fixture.ts'

for (const width of [1360, 390]) test(`用量统计对照回环出口、429 退避和停止回复 · ${width}`, { timeout: 40000 }, async t => {
  const dir = temporaryRoot('sb-usage-')
  const config = join(dir, 'pi-config')
  mkdirSync(config)
  const received: number[] = []
  const closed = Promise.withResolvers<void>()
  const provider = createServer((req, res) => {
    req.resume()
    if (req.method !== 'POST') return void res.writeHead(204).end()
    received.push(Date.now())
    res.setHeader('x-request-id', `private-provider-id-${received.length}`)
    if (received.length === 2) {
      res.writeHead(429, { 'retry-after': '1', 'content-type': 'application/json', 'x-ratelimit-remaining-requests': '0' })
      return void res.end(JSON.stringify({ error: { message: '请求过多，请稍后重试' } }))
    }
    res.setHeader('content-type', 'text/event-stream')
    const live = received.length === 3
    if (live) {
      res.setHeader('x-ratelimit-remaining-requests', '7')
      res.setHeader('x-ratelimit-reset-requests', '1m30s')
      res.on('close', () => closed.resolve())
    }
    const chunk = (delta: object, finish_reason: string | null) => res.write(`data: ${JSON.stringify({
      id: 'local', model: 'scout', object: 'chat.completion.chunk', created: 1, choices: [{ index: 0, delta, finish_reason }],
      usage: finish_reason ? { prompt_tokens: 600, completion_tokens: 80, total_tokens: 680 } : undefined,
    })}\n\n`)
    chunk({ role: 'assistant', content: live ? '正在整理对照记录。' : '已整理。' }, null)
    if (!live) {
      chunk({}, 'stop')
      res.end('data: [DONE]\n\n')
    }
  }).listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const address = provider.address()
  assert.ok(address && typeof address !== 'string')
  const lab = { api: 'openai-completions', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'fixture', models: [{ id: 'scout' }] }
  writeFileSync(join(config, 'models.json'), JSON.stringify({ providers: { lab } }))
  const preload = new URL('data:text/javascript,process.env.SWITCHBOARD_MODEL_LIMIT="1"')
  const app = await serve(dir, config, true, false, undefined, preload)
  t.after(async () => {
    provider.closeAllConnections()
    await provider[Symbol.asyncDispose]()
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const agent = await app.request('/agents', { name: '北辰', role: '复核用量记录', provider: 'lab', model: 'scout' })
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const phone = width === 390
  const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 900 }, isMobile: phone, hasTouch: phone })
  page.setDefaultTimeout(8000)
  const summary = page.getByText('用量统计', { exact: true }).first()
  const source = page.getByRole('group', { name: /^来源 [a-f0-9]{12}$/ })
  async function readUsage(name: string) {
    const response = page.waitForResponse('**/api/usage/**')
    await summary.click()
    assert.doesNotMatch(await (await response).text(), /127\.0\.0\.1|fixture|\/v1|private-provider-id|对照今天|北辰/)
    await source.waitFor()
    await source.evaluate(el => el.scrollIntoView({ block: 'center' }))
    assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth))
    assert.doesNotMatch(await source.innerHTML(), /127\.0\.0\.1|fixture|\/v1|整理/)
    if (process.env.SB_EVIDENCE) {
      mkdirSync(process.env.SB_EVIDENCE, { recursive: true })
      await page.screenshot({ path: join(process.env.SB_EVIDENCE, `${name}-${width}.png`) })
    }
    return source.innerText()
  }
  async function openWork(goal: string, requestId: string) {
    const task = await app.request('/tasks', { goal })
    const run = await app.request(`/tasks/${task.id}/runs`, { agentId: agent.id, requestId })
    await page.goto(`${app.url}/#desk/${task.id}/${run.id}`)
    await page.getByText(goal, { exact: true }).first().waitFor()
    await page.getByText('执行过程', { exact: true }).first().waitFor()
    return readUsage(requestId)
  }
  const plain = await openWork('整理上周的记录', 'no-signal')
  assert.equal(received.length, 1)
  assert.match(plain, /演练信号.*剩余请求 未知.*刷新 未知/)
  await page.getByText('680', { exact: true }).first().waitFor()
  await page.getByRole('button', { name: '整项工作', exact: true }).click()
  await source.waitFor({ state: 'detached' })
  await page.getByRole('button', { name: '本次', exact: true }).click()
  assert.equal(await source.innerText(), plain)
  await summary.click()

  const work = await openWork('汇总昨日核对记录', 'retry')
  assert.equal(received.length, 2)
  assert.match(work, /出口尝试 1 次.*已发送 1 次.*发送重试 0 次/)
  assert.match(work, /429 退避至/)
  assert.match(work, /剩余请求 0.*刷新 未知/)
  const warning = await page.getByRole('alert').filter({ hasText: '429' }).innerText()
  assert.match(warning, /请求受限/)
  assert.doesNotMatch(warning, /message|请求过多/)
  const rows = page.getByText('缓存读取', { exact: true })
  assert.equal(await rows.isVisible(), false)
  await page.getByText(/用量明细.*未知/).click()
  await rows.waitFor()
  await summary.click()

  await page.goto(`${app.url}/#mail/new/${agent.id}`)
  await page.getByLabel('对话内容', { exact: true }).fill('对照今天的记录。')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.getByText('正在整理对照记录。', { exact: true }).first().waitFor()
  const live = await readUsage('in-flight')
  assert.equal(received.length, 3)
  const shared = work.match(/来源 [a-f0-9]{12}/)
  assert.ok(shared && live.includes(shared[0]))
  assert.match(live, /在途 1.*远端未知 0/)
  assert.match(live, /演练信号.*剩余请求 7.*刷新 1m30s/)
  assert.doesNotMatch(live, /429 退避/)
  await page.getByRole('button', { name: '停止回复' }).click()
  await page.getByRole('button', { name: '停止回复' }).waitFor({ state: 'hidden' })
  await closed.promise
  const stopped = await readUsage('unknown')
  assert.match(stopped, /在途 0.*远端未知 1.*仍占位/)
  assert.match(stopped, /同来源.*可能等待.*不影响其他来源/)
  assert.match(stopped, /未绑定可信终止凭据，无法自动核查.*无法自动解除占位/)
  assert.match(stopped, /等待或重启不代表远端已结束/)
  assert.doesNotMatch(stopped, /换号|重发|超时|lab|scout|private-provider-id/)
  const question = page.getByText('我', { exact: true }).first()
  const picker = page.getByLabel('切换最近话题')
  const headerTop = await question.evaluate(el => el.getBoundingClientRect().top)
  const pickerBottom = await picker.evaluate(el => el.getBoundingClientRect().bottom)
  assert.ok(headerTop > pickerBottom, `原问题署名不应被话题栏遮住：${headerTop} <= ${pickerBottom}`)
  await page.goto(`${app.url}/#mail/new/${agent.id}`)
  await page.getByLabel('对话内容', { exact: true }).fill('只问下一个问题。')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  const cancel = page.getByRole('button', { name: '取消排队', exact: true })
  await cancel.waitFor()
  const waiting = await readUsage('waiting')
  assert.match(waiting, /排队 1/)
  assert.match(waiting, /同来源.*占位/)
  assert.match(waiting, /未绑定可信终止凭据，无法自动核查.*无法自动解除占位/)
  assert.match(waiting, /等待或重启不代表远端已结束/)
  await cancel.click()
  await cancel.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: '停止回复' }).waitFor({ state: 'hidden' })
  await page.locator('.mail-turn').getByText('回复已停止', { exact: true }).waitFor()
  assert.equal(received.length, 3)
  t.diagnostic(JSON.stringify({ received, plain, work, live, stopped, waiting }))
})
