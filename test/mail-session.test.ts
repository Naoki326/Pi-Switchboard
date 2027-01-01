import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import type { Mail } from '../src/mail.ts'
import { calls, launch, sessionFile } from './fixture.ts'
import { sameProvider } from './work-provider.ts'

async function start(t: TestContext, app: Awaited<ReturnType<typeof launch>>, agentId?: number) {
  agentId ??= (await app.request('/agents', { name: '阿青', role: '咨询', provider: 'lab', model: 'scout' })).id
  async function ask(question: string, parent?: Mail) {
    const { id } = await app.request('/mail', { agentId, requestId: crypto.randomUUID(), question, replyTo: parent?.id })
    await app.request(`/mail/${id}/wake`, {})
    return t.waitFor(async () => {
      const mail: Mail = (await app.request('/mail')).find((m: Mail) => m.id === id)
      assert.equal(mail.status, 'succeeded', mail.error ?? undefined)
      return mail
    }, { timeout: 10000 })
  }
  return { ...app, ask }
}

test('私聊重启续写，同位置并发分支只有一个沿用文件，各自继续没有兄弟消息', async t => {
  const launchWorkbench = await sameProvider(t)
  const first = await start(t, await launchWorkbench())
  const root = await first.ask('最初问题')
  await first.close()
  const app = await start(t, await launchWorkbench(), root.agentId)
  const [a,b] = await Promise.all([app.ask('甲分支',root),app.ask('乙分支',root)])
  assert.equal([a,b].filter(m => m.sessionId === root.sessionId).length, 1)
  assert.notEqual(a.sessionId,b.sessionId)
  for (const child of [a,b]) {
    const next = await app.ask('继续',child)
    assert.equal(next.sessionId,child.sessionId)
    const { messages,input } = calls(app.dir).at(-1)!
    assert.equal(input, '本次问题：继续')
    const all = JSON.stringify(messages)
    assert.match(all, /最初问题/)
    assert.ok(all.includes(child.question))
    assert.ok(!all.includes(child === a ? b.question : a.question))
  }
  const old = await app.ask('旧位置继续',root)
  assert.ok(![a.sessionId,b.sessionId].includes(old.sessionId))
  assert.doesNotMatch(JSON.stringify(calls(app.dir).at(-1)!.messages), /甲分支|乙分支/)
})

test('损坏会话只按已完成的父链重建，不覆盖原件也不混入旁支', async t => {
  const service = await launch()
  t.after(service.close)
  const app = await start(t, service)
  const root = await app.ask('根问题')
  await app.ask('不应混入', root)
  appendFileSync(sessionFile(app.dir, root.sessionId!), '{')
  const child = await app.ask('新问题', root)
  assert.notEqual(child.sessionId, root.sessionId)
  assert.match(calls(app.dir).at(-1)!.input, /根问题/)
  assert.doesNotMatch(calls(app.dir).at(-1)!.input, /不应混入/)
  assert.equal((await app.ask('再问',child)).sessionId, child.sessionId)
})
