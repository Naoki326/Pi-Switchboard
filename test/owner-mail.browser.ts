import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { ownerView } from '../src/owner-view.ts'
import { ownerDialog, productionRows, questions, requestCount, times } from './owner-dialog.ts'
import { replayLab, replayBatch } from './owner-receipt-fixture.ts'

test('原始四问：分别核对数据库计算、首个模型请求、用户可见回信及副作用', { timeout: 60000 }, async t => {
  const { app, at, post } = await replayLab()
  t.after(app.close)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { timeout: 2000 })
  t.after(() => db.close())
  db.prepare('UPDATE agents SET role=? WHERE id=1').run('此前暂停制作，未经要求不得启动。')
  await post(app.url, replayBatch(true))
  const before = productionRows(app.dir)
  const { send, page } = await ownerDialog(t, app, 7)
  const turns = [
    ['编审 通过 258','隔离 14','连续至 55','采纳 26/62','本级待推进','截至'],
    ['回件 44','未占用 1','已占用但结果未知 1', ...[82,120,121,124,132,138,175,212,249,265,267,279,303,309].map(String)],
    ['不足三天','最后可核业务产出','回件 5','未占用 1','已占用但结果未知 1','建议先核对','尚无已登记安排'],
    ['关联执行 993','本人署名成功 504','本人 492','成员4 405','303（执行成功 3 次）'],
  ]
  let previous: number | null = null
  for (const [i, question] of questions.entries()) {
    at(times[i])
    const view = ownerView(db, 7, { asOf: Date.parse(times[i]) })
    assert.equal(view.facts.counts.total, 993)
    assert.equal(view.facts.counts.selfSuccess, 504)
    assert.equal(view.receipts.current.filter(e => e.status === '通过').length, 258)
    const { letter, visible, elapsed } = await send(question)
    assert.equal(letter.replyTo, previous)
    assert.equal(letter.work, undefined)
    assert.equal(letter.createdAt, times[i])
    assert.equal(letter.context?.taskId, i === 0 ? 7 : undefined)
    previous = letter.id
    assert.equal(requestCount(app.dir), i+1)
    const wire = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n').at(-1)!
    const { messages, tools } = JSON.parse(wire)
    assert.deepEqual(tools.map((tool: { function: { name: string } }) => tool.function.name), ['read_owner_evidence'])
    assert.match(messages[0].content, /此前暂停制作，未经要求不得启动/)
    const facts = messages[0].content.split('本轮工作事实：')[1]
    assert.ok(Buffer.byteLength(facts) <= 4096)
    assert.equal(wire.split('本轮工作事实：').length, 2)
    const stored = db.prepare('SELECT taskId,transferId,reading FROM owner_answers WHERE mailId=?').get(letter.id)!
    assert.equal(JSON.parse(String(stored.reading)).version, view.version)
    assert.equal(stored.taskId, 7)
    for (const key of turns[i]) {
      assert.ok(facts.includes(key), `第 ${i+1} 问模型缺 ${key}`)
      assert.ok(visible.includes(key), `第 ${i+1} 问页面缺 ${key}`)
    }
    assert.doesNotMatch(visible, /14\.73%|已经发布|已全局暂停|已安排重发|提供工作编号|模拟接收|912 份/)
    assert.ok(visible.includes(view.version.slice(0, 12)))
    t.diagnostic(JSON.stringify({ question, elapsed, factsBytes: Buffer.byteLength(facts), requestBytes: Buffer.byteLength(wire),
      replyBytes: Buffer.byteLength(letter.answer!), visible }))
    if (process.env.OWNER_SCREENSHOTS) await page.screenshot({ path: join(process.env.OWNER_SCREENSHOTS, `turn-${i+1}.png`) })
  }
  assert.deepEqual(productionRows(app.dir), before)
  t.diagnostic(JSON.stringify({ before, after: productionRows(app.dir) }))
})
