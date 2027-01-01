import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { calls, launch, temporaryRoot } from './fixture.ts'
import { simulator } from './provider.ts'

for (const width of [1360, 390]) test(`工位和模型来源分别排队，刷新后可停止且不重发 · ${width}`, { timeout: 40000 }, async t => {
  const dir = temporaryRoot('sb-queue-')
  const gate = Promise.withResolvers<void>()
  const app = await launch(dir, {
    preload: new URL('data:text/javascript,process.env.SWITCHBOARD_SLOTS="2";process.env.SWITCHBOARD_MODEL_LIMIT="1"'),
    beforeReply: () => gate.promise,
  })
  t.after(async () => {
    gate.resolve()
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const arrivals = () => readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').filter(Boolean)
  const { request } = app
  const { id: agentId } = await request('/agents', { name: '青禾', role: '研究', provider: 'lab', model: 'scout' })
  const investment = { account: '研究', reason: '优先修复制作故障', urgency: 'background', deferUntil: '2027-05-04T17:00:00Z' }
  async function start(goal: string, exclusive?: string[]) {
    const task = await request('/tasks', { goal, investment })
    const { id } = await request(`/tasks/${task.id}/runs`, { agentId, requestId: goal, exclusive })
    return { id, url: `${app.url}/#desk/${task.id}/${id}` }
  }
  await start('核对制作记录', ['渲染台甲'])
  await t.waitFor(() => assert.equal(arrivals().length, 1))
  const model = await start('核对研究结论')
  const attempt = async (owner: string) => (await request(`/usage/${owner}`)).requests[0]
  await t.waitFor(async () => assert.equal((await attempt(`run/${model.id}`))?.state, 'waiting'))
  // Waiting for the first model leaves the second station free. Fill it with real work on another source.
  const otherDir = join(dir, 'other')
  const other = await simulator(otherDir, false, () => gate.promise)
  t.after(other.close)
  const path = join(dir, 'pi-config', 'models.json')
  const config = JSON.parse(readFileSync(path, 'utf8'))
  const { baseUrl } = JSON.parse(readFileSync(join(other.agentDir, 'models.json'), 'utf8')).providers.lab
  config.providers.lab.models.push({ id: 'observer', baseUrl })
  writeFileSync(path, JSON.stringify(config))
  const otherAgent = await request('/agents', { name: '林深', role: '复核', provider: 'lab', model: 'observer' })
  const busy = await request('/tasks', { goal: '独立来源占用另一个工位' })
  await request(`/tasks/${busy.id}/runs`, { agentId: otherAgent.id, requestId: 'busy' })
  await t.waitFor(() => assert.deepEqual(calls(otherDir).map(call => call.model), ['observer']))
  const station = await start('比对两版数据')
  const mail = await request('/mail', { agentId, question: '请解释报价差异', requestId: 'price' })
  await request(`/mail/${mail.id}/wake`, {})
  await t.waitFor(async () => assert.equal((await attempt(`mail/${mail.id}`))?.state, 'waiting'))
  await t.waitFor(async () => assert.equal((await attempt(`run/${model.id}`))?.state, 'waiting'))

  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: 844 }, timezoneId: 'UTC' })
  page.setDefaultTimeout(6000)
  const posts: string[] = []
  page.on('request', r => { if (r.method() === 'POST') posts.push(new URL(r.url()).pathname) })
  async function capture(name: string) {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (!process.env.SB_EVIDENCE) return
    mkdirSync(process.env.SB_EVIDENCE, { recursive: true })
    await page.screenshot({ path: `${process.env.SB_EVIDENCE}/${name}-${width}.png` })
  }
  const record = page.getByLabel('成果与协作')
  for (const run of [station, model]) {
    const wait = run === station ? '等待空闲工位' : '等待模型来源'
    await page.goto(run.url)
    await record.getByText(wait, { exact: true }).waitFor()
    await page.reload()
    await record.getByText(wait, { exact: true }).waitFor()
    const text = await record.innerText()
    assert.match(text, /研究.*后台.*优先修复制作故障.*可推迟至.*17:00/)
    assert.doesNotMatch(text, /执行中|正在执行|正在调查|调查中|已发送/)
    assert.doesNotMatch(text, run === station ? /等待模型来源/ : /等待空闲工位/)
    if (width > 1000) assert.match(await page.getByLabel('工作队列', { exact: true }).innerText(), new RegExp(wait))
    await capture(run === station ? 'station' : 'work-model')
    assert.equal(await record.getByPlaceholder('补充给当前执行者…').count(), 0)
    if (run === model) assert.doesNotMatch(await page.getByLabel('当前推进').innerText(), /工位占用/)
    await page.getByRole('button', { name: '取消排队', exact: true }).click()
    await record.getByText('已停止', { exact: true }).first().waitFor()
  }
  assert.equal(await attempt(`run/${station.id}`), undefined)
  const device = await start('复核镜头', ['渲染台甲'])
  await page.goto(device.url)
  const stop = page.getByRole('button', { name: '取消排队', exact: true })
  await stop.waitFor()
  assert.match(await record.innerText(), /独占资源.*渲染台甲/s)
  assert.doesNotMatch(await record.innerText(), /等待空闲工位|执行中/)
  await capture('device')
  await stop.click()
  await record.getByText('已停止', { exact: true }).first().waitFor()
  assert.equal(await attempt(`run/${device.id}`), undefined)
  await page.goto(`${app.url}/#mail/${mail.id}`)
  const turn = page.locator('.mail-turn')
  await turn.getByText(/排队中.*模型来源/).waitFor()
  await page.reload()
  await turn.getByText(/排队中.*模型来源/).waitFor()
  assert.match(await turn.innerText(), /话题 #1.*等待答复/)
  assert.doesNotMatch(await page.locator('body').innerText(), /正在回复|已发送|继续发送|执行中|重新发送/)
  await capture('mail-model')
  await turn.getByText('用量统计', { exact: true }).click()
  await turn.getByText(/排队 1/).waitFor()
  await capture('mail-usage')
  const usage = await turn.innerText()
  assert.equal(await page.getByPlaceholder('补充给当前执行者…').count(), 0)
  await page.getByRole('button', { name: '取消排队', exact: true }).click()
  await turn.getByText('回复已停止').waitFor()
  assert.deepEqual(posts, [station, model, device].map(run => `/api/runs/${run.id}/stop`).concat(`/api/mail/${mail.id}/stop`))
  for (const owner of [`run/${model.id}`, `mail/${mail.id}`]) {
    const result = await attempt(owner)
    assert.equal(result.state, 'cancelled')
    assert.equal(result.sentAt, null)
  }
  assert.equal(arrivals().length, 1)
  const next = await request('/mail', { agentId, question: '独立咨询税率', requestId: 'tax' })
  await request(`/mail/${next.id}/wake`, {})
  await page.goto(`${app.url}/#mail/${next.id}`)
  await turn.getByText('独立咨询税率').waitFor()
  await turn.getByText(/排队中.*模型来源/).waitFor()
  gate.resolve()
  await turn.getByText('已回信', { exact: true }).waitFor()
  assert.doesNotMatch(await turn.innerText(), /排队中/)
  await t.waitFor(async () => assert.equal((await request('/tasks')).find((task: { id: number }) => task.id === 1).runs[0].status, 'succeeded'))
  assert.equal(arrivals().filter(line => line.includes('独立咨询税率')).length, 1)
  assert.doesNotMatch(arrivals().join('\n'), /比对两版数据|核对研究结论|请解释报价差异|复核镜头/)
  assert.doesNotMatch(usage, /执行中|已发送 [1-9]/)
})
