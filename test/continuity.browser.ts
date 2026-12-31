import test from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { setTimeout as delay } from 'node:timers/promises'
import { launch } from './fixture.ts'
import type { Task } from '../src/model.ts'

test('只填目标，提交即关闭浏览器，不靠轮询或外部会话唤醒负责人', { timeout: 45000 }, async t => {
  const app = await launch()
  t.after(app.close)
  for (const name of ['甲', '总管', '乙']) await app.request('/agents', { name, role: name, model: 'scout', provider: 'lab' })
  const browser = await chromium.launch({ executablePath: process.env.CHROME, channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 360, height: 780 } })
  page.setDefaultTimeout(10000)
  await page.goto(app.url)
  await page.getByRole('button', { name: '交代工作', exact: true }).click()
  const form = page.getByRole('dialog')
  await form.getByLabel('工作目标').fill('按完全离线标准调研协作框架')
  assert.match(await form.innerText(), /自主推进由总管负责/)
  assert.ok(await form.evaluate(element => element.scrollWidth <= element.clientWidth))
  const response = page.waitForResponse(r => r.url().endsWith('/api/tasks/advance'))
  await form.getByRole('button', { name: '自主推进', exact: true }).click()
  assert.equal((await response).status(), 201)
  await browser.close()
  for (let n = 0; n < 100; n++) {
    const [task]: Task[] = await app.request('/tasks')
    if (task.runs.length === 2 && task.runs[0].status === 'succeeded') {
      assert.equal(task.owner, '总管')
      assert.equal(task.reviews.length, 2)
      assert.equal(task.runs[0].resumedFrom, task.runs[1].id)
      assert.match(task.runs[0].output, /LangGraph/)
      assert.equal(task.acceptedAt, null)
      return
    }
    await delay(150)
  }
  assert.fail('关闭页面后负责人未交回汇总结果')
})
