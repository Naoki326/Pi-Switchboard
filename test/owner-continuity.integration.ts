import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { launch, messages } from './fixture.ts'
import { ownerReading } from '../src/control-host.ts'
import { ownerWindow } from '../src/owner-view.ts'
import { seedOwner } from './owner-fixture.ts'
import type { Mail } from '../src/mail.ts'

test('无凭据时沿来源查共享材料，模型原答就是回信和下一轮历史', { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  seedOwner(app.dir)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const note = db.prepare("INSERT INTO board(taskId,kind,author,text,createdAt) VALUES(?,'note','校验员',?,?)")
  const at = new Date().toISOString()
  note.run(15, '冷链封箱批次乙已称重，未发运', at)
  note.run(15, '移交仓库', at)
  note.run(16, '包装待补，其他批次不受影响', at)
  db.prepare("INSERT INTO tasks(id,goal,creator,owner,createdAt) VALUES(777,'无关项目','我','我',?)").run(at)
  note.run(777, '不要带入此项', at)
  for (let i = 0; i < 20; i++) note.run(7, `主项流水 ${i}`, at)
  const read = () => ownerReading(db, { taskId: 7, transferId: 1, cycle: 0, agentId: 1 }, 'mail:1', ownerWindow(''))
  const initial = read()
  assert.throws(() => initial.records({ taskId: 777 }), /范围/)
  const cross = initial.records({})
  assert.ok(cross.some(row => row.taskId === 15 && row.text === '移交仓库'))
  assert.ok(cross.some(row => row.taskId === 16 && row.text.startsWith('包装待补')))
  assert.equal(initial.records({ kind: 'board', offset: 19 })[0].text, '主项流水 0')
  assert.equal(initial.records({ taskId: 15, kind: 'board', offset: 1 })[0].text, '冷链封箱批次乙已称重，未发运')
  const viewed = read()
  viewed.records({ taskId: 15, kind: 'board', offset: 1 })
  db.prepare("UPDATE board SET text=text || '。' WHERE text LIKE '冷链封箱%'").run()
  assert.throws(() => viewed.verify(), /变化/)
  note.run(16, '包装待补，token=private-value', at)
  assert.throws(() => initial.records({ taskId: 15 }), /变化/)
  assert.doesNotMatch(read().brief, /private-value/)
  let previous: Mail | undefined
  for (const question of ['目前进度如何', '简单说说', '封箱那笔你再翻一下', '哪一步还欠着？']) {
    const { id } = await app.request('/mail', { agentId: 1, requestId: crypto.randomUUID(), question,
      ...(previous ? { replyTo: previous.id } : { context: { taskId: 7 } }) })
    await app.request(`/mail/${id}/wake`, {})
    const mail: Mail = await t.waitFor(async () => {
      const [m] = await app.request('/mail')
      assert.equal(m.status, 'succeeded', m.error ?? '')
      return m
    }, { timeout: 5000 })
    const session = messages(app.dir, mail.sessionId!)
    const answer = session.findLast(m => m.role === 'assistant').content.filter((c: { type: string }) => c.type === 'text')
    assert.equal(mail.answer, answer.map((c: { text: string }) => c.text).join(''))
    const raw = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n').at(-1)!
    assert.doesNotMatch(raw, /不要带入此项|用两句短话|private-value/)
    const { messages: wire, tools } = JSON.parse(raw)
    assert.match(wire[0].content, /移交仓库/)
    assert.match(wire[0].content, /包装待补/)
    assert.ok(tools.some((x: { function: { name: string } }) => x.function.name === 'read_work_records'))
    if (previous) {
      assert.equal(mail.sessionId, previous.sessionId)
      assert.ok(wire.some((m: { role: string; content: string }) => m.role === 'assistant' && m.content === previous!.answer))
    }
    if (question.includes('封箱')) {
      assert.equal(wire.at(-1).role, 'tool')
      assert.match(JSON.stringify(wire.at(-1)), /冷链封箱批次乙已称重，未发运/)
      assert.doesNotMatch(JSON.stringify(wire.at(-1)), /包装待补/)
    } else assert.doesNotMatch(raw, /冷链封箱批次乙/)
    previous = mail
  }
})
