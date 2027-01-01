import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { join } from 'node:path'
import type { Mail } from '../src/mail.ts'
import { continuousFixture } from './continuous-fixture.ts'
import { calls, launch, messages, prepare, serve } from './fixture.ts'

type App = Awaited<ReturnType<typeof serve>>
async function send(app: App, question: string, replyTo?: number) {
  const { id } = await app.request('/mail', { agentId: 1, requestId: crypto.randomUUID(), question, replyTo })
  await app.request(`/mail/${id}/wake`, {})
  return id as number
}
function finished(t: TestContext, app: App, id: number, status = 'succeeded') {
  return t.waitFor(async () => {
    const mail = (await app.request('/mail') as Mail[]).find(m => m.id === id)!
    assert.equal(mail.status, status, mail.error ?? undefined)
    return mail
  }, { timeout: 12000 })
}

for (const crash of [false, true]) test(`私聊${crash ? '中途重启' : '停止'}后显式接续保留工具结果，重放不重复唤醒`, { timeout: 25000 }, async t => {
  const app = await continuousFixture()
  t.after(app.close)
  const first = await finished(t, app, await send(app, '列出工具'))
  const id = await send(app, '展开说明', first.id)
  await t.waitFor(async () => assert.match((await app.request(`/live/mail/${id}`)).text, /原始记录/))
  let next: App = app
  try {
    if (crash) {
      await app.shutdown()
      next = await serve(app.dir, join(app.dir, 'pi-config'), true)
    } else await app.request(`/mail/${id}/stop`, {})
    await finished(t, next, id, crash ? 'interrupted' : 'stopped')
    app.release()
    const [a, b] = await Promise.all([1,2].map(() => next.request(`/mail/${id}/continue`, {})))
    assert.equal(a.id, b.id)
    const result = await finished(t, next, a.id)
    if (crash) {
      assert.equal(result.sessionMode, 'fork')
      assert.notEqual(result.sessionId, first.sessionId)
    } else assert.equal(result.sessionId, first.sessionId)
    const transcript = messages(app.dir, result.sessionId!)
    assert.equal(transcript.filter(m => m.role === 'toolResult').length, 1)
    assert.equal(transcript.filter(m => m.role === 'user' && JSON.stringify(m).includes('展开说明')).length, 1)
    const follow = await finished(t, next, await send(next, '最后一问', a.id))
    assert.equal(follow.sessionId, result.sessionId)
  } finally {
    if (next !== app) await next.close()
  }
})

for (const manual of [true, false]) test(`长私聊${manual ? '手动' : '自动'}压缩后原会话仍可追问，旧位置保留原文`, { timeout: 25000 }, async t => {
  const app = await launch(undefined, { contextWindow: manual ? 180000 : 43000 })
  t.after(app.close)
  await prepare(app)
  const first = await finished(t, app, await send(app, '早期原文' + 'a'.repeat(30000)))
  const middle = await finished(t, app, await send(app, '较近记录' + 'b'.repeat(50000), first.id))
  if (manual) await app.request(`/live/mail/${middle.id}/compact`, {})
  const last = await finished(t, app, await send(app, '压缩后继续', middle.id))
  assert.equal(first.sessionId, last.sessionId)
  assert.match(JSON.stringify(calls(app.dir).at(-1)!.messages), /模拟摘要：早期核对完毕/)
  const branch = await finished(t, app, await send(app, '另开分支', first.id))
  assert.notEqual(first.sessionId, branch.sessionId)
  const input = JSON.stringify(calls(app.dir).at(-1)!.messages)
  assert.match(input, /早期原文/)
  assert.doesNotMatch(input, /较近记录|压缩后继续/)
})
