import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import type { Mail } from '../src/mail.ts'
import { calls, launch, sessionFile } from './fixture.ts'

test('旧信能查看，中断后迟到的原生工具记录不能被续写或带进新请求', { timeout: 20000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const agent = { role: '咨询', provider: 'lab', model: 'scout' }
  const { id: agentId } = await app.request('/agents', { ...agent, name: '甲' })
  const { id: other } = await app.request('/agents', { ...agent, name: '乙' })
  async function read(client: typeof app, id: number) {
    return (await client.request('/mail') as Mail[]).find(m => m.id === id)!
  }
  async function delivered(client: typeof app, id: number) {
    return t.waitFor(async () => {
      const mail = await read(client, id)
      assert.equal(mail.status, 'succeeded', mail.error ?? undefined)
      return mail
    }, { timeout: 5000 })
  }
  const root = await app.request('/mail', { agentId, requestId: 'quote', question: '旧报价还在吗' })
  await app.request(`/mail/${root.id}/wake`, {})
  const first = await delivered(app, root.id)
  const follow = await app.request('/mail', { agentId, requestId: 'shipping', question: '运费另算吗', replyTo: first.id })
  await app.request(`/mail/${follow.id}/wake`, {})
  const prior = await delivered(app, follow.id)
  await app.close()
  const file = sessionFile(app.dir, prior.sessionId!)
  const writer = SessionManager.open(file, join(app.dir, 'sessions'))
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  db.prepare("UPDATE mail SET status='interrupted',sessionLeaf=NULL,answer=NULL WHERE id=?").run(prior.id)
  db.close()
  const next = await launch(app.dir)
  t.after(next.close)
  assert.equal((await read(next, first.id)).answer, first.answer)
  assert.equal((await read(next, prior.id)).question, '运费另算吗')
  await assert.rejects(next.request('/mail', { agentId: other, replyTo: first.id, requestId: 'wrong', question: '追问' }), /原收件人/)
  writer.appendMessage({ role: 'toolResult', toolCallId: 'late', toolName: 'read', isError: false,
    content: [{ type: 'text', text: '晚到的私有工具记录' }], timestamp: Date.now() })
  const before = readFileSync(file)
  const continued = await next.request(`/mail/${prior.id}/continue`, {})
  const done = await delivered(next, continued.id)
  assert.equal(done.sessionMode, 'rebuild')
  assert.match(done.recovery!, /写入者.*重建/)
  assert.notEqual(done.sessionId, prior.sessionId)
  const request = JSON.stringify(calls(next.dir).at(-1)!.messages)
  assert.match(request, /旧报价还在吗/)
  assert.match(request, /运费另算吗/)
  assert.doesNotMatch(request, /晚到的私有工具记录/)
  assert.deepEqual(readFileSync(file), before)
  assert.equal((await read(next, first.id)).answer, first.answer)
})
