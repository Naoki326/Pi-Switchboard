import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { Task } from '../src/model.ts'
import { launch } from './fixture.ts'
import { ownerDialog, productionRows, questions, requestCount, times } from './owner-dialog.ts'
import { seedOwner } from './owner-fixture.ts'

test('原入口：工作来源不扩大管理范围，本级没有执行不代表没有团队产出', { timeout: 60000 }, async t => {
  if (process.env.OWNER_REPLAY) {
    const trace = JSON.parse(readFileSync(join(process.env.OWNER_REPLAY, 'trace.json'), 'utf8'))
    assert.deepEqual(trace.turns.map((turn: { at: string }) => turn.at), times)
    assert.deepEqual(trace.turns.map((turn: { ids: number[] }) => turn.ids), [[], [], [], []])
  }
  const app = await launch()
  t.after(app.close)
  const { taskId } = seedOwner(app.dir)
  const before = productionRows(app.dir)
  const { page, send, task } = await ownerDialog(t, app, taskId)
  assert.equal(task.runs.length, 0)
  const child = (await app.request('/tasks') as Task[]).find(task => task.id === 16)!
  assert.equal(child.internal?.length, 79)
  assert.equal(child.runs.length, 0)
  let parent: number | null = null
  for (const question of questions) {
    const { letter, visible, elapsed, messages } = await send(question)
    assert.equal(letter.replyTo, parent)
    assert.deepEqual(letter.context, parent ? undefined : { taskId })
    assert.equal(letter.work, undefined)
    parent = letter.id
    t.diagnostic(JSON.stringify({ question, elapsed, inputBytes: Buffer.byteLength(JSON.stringify(messages)), visible }))
  }
  assert.equal(requestCount(app.dir), questions.length)
  assert.match((await send(`核对现行工作 task_get ${taskId}`)).letter.answer!, /只可操作/)
  for (const id of [taskId, child.id]) {
    const { letter } = await send(`工作 #${id} 核对现行工作 task_get ${id}`)
    assert.deepEqual(letter.work?.ids, [id])
    const result = JSON.parse(JSON.parse(letter.answer!).content[0].text)
    assert.deepEqual(result.runs, [])
    assert.equal(result.phase, '待推进')
    assert.equal(result.internal, undefined)
  }
  assert.deepEqual(productionRows(app.dir), before)
  await page.goto(`${app.url}/#desk/${child.id}`)
  await page.locator('.internal-executions > summary').click()
  assert.equal(await page.locator('.internal-executions > :not(summary)').count(), 79)
  t.diagnostic(JSON.stringify({ before, notes: task.board.length, internal: child.internal?.length }))
})
