import test from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { launch, waitRun } from './fixture.ts'
import type { Task } from '../src/model.ts'

for (const width of [1360, 390]) test(`一次提交三项，从原处核对两版和维持原状建议 · ${width}px`, async t => {
  const app = await launch()
  t.after(app.close)
  const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: 840 }, hasTouch: width < 600 })
  page.setDefaultTimeout(7000)
  const { id: agentId } = await app.request('/agents', { name: '林深', role: '核对阅读体验', provider: 'lab', model: 'scout' })
  const { id } = await app.request('/tasks', { goal: '改善阅读体验' })
  const root = `/tasks/${id}`
  await app.request(root + '/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const original = await app.request(root + '/runs', { agentId, requestId: 'original' })
  await waitRun(app, original.id, r => r.status === 'succeeded')
  await page.goto(`${app.url}/#desk/${id}/${original.id}`)
  const reader = page.getByRole('dialog', { name: '成果阅览器' })
  const progress = reader.getByRole('region', { name: '意见跟进' })
  const form = page.getByRole('dialog', { name: '提出意见' })
  async function submit() {
    const receipt = page.waitForResponse(`**/api${root}/runs`)
    await form.getByRole('button', { name: '确认启动补充' }).click()
    const { id } = await (await receipt).json()
    await form.getByRole('button', { name: '完成', exact: true }).click()
    return waitRun(app, id, r => r.status === 'succeeded')
  }
  await page.getByRole('button', { name: '打开阅览器' }).click()
  await reader.getByRole('button', { name: '提出意见' }).click()
  await form.getByLabel('你的意见').fill('调大字号\n图片预览\n历史折叠')
  const first = await submit()
  await progress.getByText(/阶段交付.*2 项待补/).waitFor()
  assert.match(await progress.innerText(), /调大字号.*已验证.*实测正文 18px.*图片预览.*已修改.*未验证.*实机验证双击.*历史折叠.*受阻.*缺历史样本.*补齐长列表样本/s)
  await progress.getByRole('button', { name: '补齐剩余项' }).click()
  assert.match(await form.innerText(), /图片预览.*历史折叠/s)
  const second = await submit()
  await page.reload()
  await page.getByRole('button', { name: '打开阅览器' }).click()
  await progress.getByText(/建议维持原状/).first().waitFor()
  assert.match(await progress.innerText(), /图片预览.*已验证.*手机双击成功.*历史折叠.*建议维持原状.*核对百条历史.*折叠会隐藏待办.*保留展开/s)
  assert.equal(await progress.getByRole('button', { name: '补齐剩余项' }).count(), 0)
  assert.equal(await progress.evaluate(el => el.scrollWidth <= el.clientWidth), true)
  const version = reader.getByLabel('正在阅读的版本')
  for (const [number, run] of [[2, first], [3, second]] as const) {
    await progress.getByRole('button', { name: `打开回应交付 · 第 ${number} 次` }).click()
    assert.equal(await version.inputValue(), run.id)
    await reader.getByText(run.output, { exact: true }).first().waitFor()
    assert.match(await reader.innerText(), number === 2 ? /缺历史样本/ : /保留展开/)
    await version.selectOption(original.id)
  }
  const [task]: Task[] = (await app.request('/desk')).tasks
  assert.equal(task.acceptedAt, null)
  assert.equal(task.runs.length, 3)
  assert.equal(task.runs[0].feedback?.id, first.id)
  await reader.getByRole('button', { name: '关闭阅览器' }).click()
  await page.getByRole('link', { name: '打开回应交付 · 第 3 次' }).click()
  await page.getByRole('button', { name: '验收任务', exact: true }).click()
  await page.getByRole('button', { name: '确认验收' }).click()
  await page.getByRole('button', { name: '重新打开' }).waitFor()
  assert.equal((await app.request('/desk')).tasks[0].acceptedRunId, second.id)
})
