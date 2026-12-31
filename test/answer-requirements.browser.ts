import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import type { Task } from '../src/model.ts'
import { calls, serve, temporaryRoot, waitRun } from './fixture.ts'
import { simulator } from './provider.ts'

for (const action of ['答复并继续', '仅记录答复']) test(`工作台${action}：接续只发一次，重启仍能从要求核对原话和替代依据`, async t => {
  const dir = temporaryRoot('switchboard-answer-')
  const lab = await simulator(dir)
  let app = await serve(dir, lab.agentDir, true)
  t.after(async () => { await app.close(); await lab.close() })
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  const agent = await app.request('/agents', { name: '林深', role: '协调', provider: 'lab', model: 'lead' })
  const question = '归档保留七天还是三个月？'
  const input = { question, requirement: { key: '1:0', quote: '七天', options: [
    { answer: '七天', replacement: '七天' }, { answer: '三个月', replacement: '三个月' },
  ] } }
  const { id } = await app.request('/tasks', { goal: '归档保留七天，按日分组', criteria: '按月核对', context: '待决演练=' + JSON.stringify(input) })
  const run = await app.request(`/tasks/${id}/runs`, { requestId: 'ask', agentId: agent.id })
  await waitRun(app, run.id, r => r.status === 'succeeded')
  await page.goto(`${app.url}/#desk/${id}`)
  const answer = action === '仅记录答复' ? '三个月' : '后者。'
  const submit = async (name: string) => {
    const posted = page.waitForResponse(r => r.url().endsWith('/answer'))
    await page.getByRole('button', { name, exact: true }).click()
    return (await posted).json()
  }
  if (action === '仅记录答复') {
    await page.getByRole('button', { name: answer, exact: true }).click()
    assert.equal((await submit(action)).id, null)
    const row = page.getByRole('region', { name: '要求与验收' }).getByRole('listitem').filter({ hasText: '归档保留三个月，按日分组' })
    await row.getByText('未确认收到', { exact: true }).waitFor()
    assert.equal(calls(dir).length, 1)
  } else await page.getByLabel('答复内容').fill(answer)
  const { id: continued } = await submit(action === '仅记录答复' ? '按答复继续' : action)
  await waitRun(app, continued, r => r.status === 'succeeded')
  const [task]: Task[] = await app.request('/tasks')
  const entry = task.board.find(b => b.kind === 'question')!
  assert.equal(entry.requirementDecision, task.requirements![0].decision)
  assert.equal(entry.continuationId, continued)
  const replay = await app.request(`/board/${entry.id}/answer`, { text: answer, resume: true })
  assert.equal(replay.id, continued)
  const received = calls(dir)
  assert.equal(received.length, 2)
  assert.match(received[1].input, /^工作目标：归档保留三个月，按日分组$/m)
  assert.match(received[1].input, /^验收要求：按月核对$/m)
  await page.goto('about:blank')
  await app.close()
  app = await serve(dir, lab.agentDir, true)
  await page.goto(`${app.url}/#desk/${id}`)
  const row = page.getByRole('region', { name: '要求与验收' }).getByRole('listitem').filter({ hasText: '归档保留三个月，按日分组' })
  await row.getByText('待核对', { exact: true }).click()
  assert.match(await row.innerText(), /执行已获得/)
  await row.getByRole('button', { name: '归档保留三个月，按日分组', exact: true }).click()
  const current = await row.innerText()
  assert.match(current, /原始交代[\s\S]*归档保留七天，按日分组/)
  assert.ok(current.includes(question) && current.includes(`你的答复：${answer}`), current)
  const history = await page.getByRole('region', { name: '任务黑板' }).innerText()
  assert.match(history, /归档保留七天，按日分组 → 归档保留三个月，按日分组/)
  assert.ok(history.includes(question) && history.includes(answer), history)
  assert.ok(history.includes(`问题 #${entry.id} · 决定 #${entry.requirementDecision}`), history)
})
