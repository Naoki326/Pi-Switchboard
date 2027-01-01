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

test('私聊模型来源改变后只按原信问答重建，不带旧工具结果和旁支', async t => {
  const launchWorkbench = await sameProvider(t)
  const first = await start(t, await launchWorkbench())
  await first.request('/tasks', { goal: '离线方案甲' })
  const root = await first.ask('查工作：离线方案')
  assert.equal(root.answer, '找到1项候选：离线方案甲')
  const sibling = await first.ask('维持原方案', root)
  assert.equal(sibling.sessionId, root.sessionId)
  assert.match(JSON.stringify(calls(first.dir).at(-1)!.messages), /ownerAgentId/)
  await first.close()

  const service = await launch(first.dir)
  t.after(service.close)
  const app = await start(t, service, root.agentId)
  const child = await app.ask('请比较候选', root)
  assert.equal(child.replyTo, root.id)
  assert.equal(child.sessionMode, 'rebuild')
  assert.notEqual(child.sessionId, root.sessionId)
  assert.match(child.recovery!, /环境.*本分支问答重建.*旧工具过程/)
  const requests = calls(app.dir)
  assert.equal(requests.length, 3)
  const { input, messages } = requests[2]
  assert.equal(input, `原问题：${root.question}\n回复：${root.answer}\n\n本次问题：请比较候选`)
  assert.doesNotMatch(JSON.stringify(messages), /ownerAgentId|维持原方案/)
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
