import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { TestContext } from 'node:test'
import { chromium } from 'playwright-core'
import type { Mail } from '../src/mail.ts'
import { calls, type launch } from './fixture.ts'

export const questions = ['整体进展如何', '说详细点', '3天前就是14.73了吧？这几天你做了什么？怎么没动呢', '查清楚你负责的这个工作做了什么，这才是我关注的']
export const times = ['01:53:46.177', '01:54:58.930', '01:56:02.359', '01:57:17.580'].map(time => `2027-01-01T${time}Z`)

export function productionRows(dir: string) {
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  try {
    const tables = ['tasks','runs','team_changes','internal_runs','internal_history','board','child_reviews','acceptances','releases','event_receipts','outcome_receipts']
    return Object.fromEntries(tables.filter(name => db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name))
      .map(name => [name, db.prepare(`SELECT count(*) AS n FROM ${name}`).get()!.n]))
  } finally { db.close() }
}

export async function ownerDialog(t: TestContext, app: Awaited<ReturnType<typeof launch>>, taskId: number) {
  const browser = await chromium.launch({ executablePath: process.env.CHROME, channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1520, height: 960 } })
  page.setDefaultTimeout(10000)
  const task = (await app.request('/tasks')).find((item: { id: number }) => item.id === taskId)
  await page.goto(`${app.url}/#desk/${taskId}`)
  await page.getByRole('button', { name: `找${task.owner}聊聊`, exact: true }).click()
  async function send(question: string) {
    const editor = page.getByLabel('对话内容', { exact: true })
    await editor.fill(question)
    const start = performance.now()
    await page.getByRole('button', { name: '发送', exact: true }).click()
    const turn = page.locator('.mail-turn').filter({ has: page.locator('.mail-question').filter({ hasText: question }) }).last()
    const visible = await turn.locator('.mail-answer').innerText()
    const elapsed = performance.now() - start
    const [letter]: Mail[] = await app.request('/mail')
    assert.equal(letter.question, question)
    assert.equal(letter.status, 'succeeded', letter.error ?? '')
    assert.equal(letter.taskId, null)
    const { messages } = calls(app.dir).at(-1)!
    assert.ok(JSON.stringify(messages.at(-1)).includes(question))
    return { letter, visible, elapsed, messages }
  }
  return { page, send, task }
}

export function requestCount(dir: string) {
  return readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').filter(Boolean).length
}
