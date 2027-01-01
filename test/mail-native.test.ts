import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { Mail } from '../src/mail.ts'
import { calls, launch, sessionFile } from './fixture.ts'

test('私信同号重取不重投，原生会话交回的叶与受管出口都属于这封信', { timeout: 25000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { id: agentId } = await app.request('/agents', { name: '小周', role: '咨询', provider: 'lab', model: 'scout' })
  const input = { agentId, requestId: crypto.randomUUID(), question: '/skill:review 这只是报价原文' }
  const { id } = await app.request('/mail', input)
  await app.request(`/mail/${id}/wake`, {})
  const mail = await t.waitFor(async () => {
    const result: Mail = (await app.request('/mail')).find((m: Mail) => m.id === id)
    assert.ok(!['queued', 'running'].includes(result.status))
    return result
  }, { timeout: 15000 })
  assert.equal(mail.status, 'succeeded', mail.error ?? undefined)
  assert.deepEqual(await app.request('/mail', input), mail)
  await app.request(`/mail/${id}/wake`, {})
  await assert.rejects(app.request('/mail', { ...input, question: '另一份报价' }), /另一封邮件/)
  assert.deepEqual(calls(app.dir).map(c => c.input), ['本次问题：/skill:review 这只是报价原文'])
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const receipt = db.prepare(`SELECT m.sessionLeaf FROM mail m JOIN session_handoffs h
    ON h.kind='mail' AND h.owner=CAST(m.id AS TEXT) AND h.sessionId=m.sessionId
    WHERE m.id=? AND h.receipt IS NOT NULL`).get(id)
  assert.ok(receipt, '成功回信没有原生写者回收凭据')
  const leaf = JSON.parse(readFileSync(sessionFile(app.dir, mail.sessionId!), 'utf8').trim().split('\n').at(-1)!)
  assert.deepEqual([leaf.id, leaf.customType, leaf.data], [receipt.sessionLeaf, 'switchboard.mail', id])
  const attempts = db.prepare('SELECT kind,owner,state FROM outbound_attempts').all()
  assert.deepEqual(attempts.map(row => [row.kind, row.owner, row.state]), [['mail', String(id), 'finished']])
})
