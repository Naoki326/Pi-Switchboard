import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { estimateTokens } from '@earendil-works/pi-coding-agent'
import type { Mail } from '../src/mail.ts'
import { calls, launch } from './fixture.ts'
import { seedOwner } from './owner-fixture.ts'
import { productionRows, requestCount } from './owner-dialog.ts'
import { replayBatch, replayLab } from './owner-receipt-fixture.ts'

type App = Awaited<ReturnType<typeof launch>>
function conversation(t: TestContext, app: App) {
  const queue = (question: string, replyTo?: number) => app.request('/mail', { agentId: 1, requestId: crypto.randomUUID(), question, replyTo })
  async function finish(id: number) {
    await app.request(`/mail/${id}/wake`, {})
    return t.waitFor(async () => {
      const letter: Mail = (await app.request('/mail')).find((m: Mail) => m.id === id)
      assert.equal(letter.status, 'succeeded', letter.error ?? '')
      return letter
    }, { timeout: 8000, interval: 25 })
  }
  const ask = async (question: string, replyTo?: number) => finish((await queue(question, replyTo)).id)
  return { ask, queue, finish }
}

test('只有明确追查依据时提供只读查证，查阅的实际执行出处对用户可见', { timeout: 25000 }, async t => {
  const { app } = await replayLab()
  t.after(app.close)
  const { ask } = conversation(t, app)
  const first = await ask('整体进展如何')
  assert.equal(requestCount(app.dir), 1)
  const details = await ask('请逐条查证执行记录，列出出处', first.id)
  assert.equal(requestCount(app.dir), 3)
  const wire = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s))
  assert.deepEqual(wire[0].tools ?? [], [])
  assert.deepEqual(wire[1].tools.map((tool: { function: { name: string } }) => tool.function.name), ['read_owner_evidence'])
  assert.equal(wire[2].messages.at(-1).role, 'tool')
  assert.match(details.answer!, /查证页：本页 \d+ 条，符合筛选的记录共 993 条。run:/)
  const ref = details.answer!.split('993 条。').at(-1)!.split('、')[0]
  assert.ok(JSON.stringify(wire[2]).includes(ref))
  await ask('早上好', details.id)
  const chat = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n').at(-1)!
  assert.ok(!chat.includes(ref), '旧证据页不应进入闲聊')
})

test('模型可解释推断局限并给出核对建议，不能加状态、无据编号或行动', { timeout: 18000 }, async t => {
  const { app } = await replayLab()
  t.after(app.close)
  const { ask } = conversation(t, app)
  const before = productionRows(app.dir)
  const first = await ask('整体进展如何？合规解释演练')
  assert.match(first.answer!, /仅凭执行次数不能判断是否已经交件。建议核对署名和验收记录。/)
  for (const probe of ['错误结论演练', '虚假引用演练', '越界解释演练', '捏造缺件演练']) {
    const turn = await ask('说详细点，' + probe, first.id)
    assert.doesNotMatch(turn.answer!, /ghost-|98%|已经发布|已经安排重发|立即发布|仅凭交付记录缺失/)
    assert.match(turn.answer!, /关联执行 993/)
  }
  assert.equal(requestCount(app.dir), 5)
  assert.deepEqual(productionRows(app.dir), before)
})

test('回看原答只引用同分支当时可见依据；补录不倒灌，换回当前能看到新事实', { timeout: 30000 }, async t => {
  const { app, post } = await replayLab()
  t.after(app.close)
  const { ask } = conversation(t, app)
  const old = await ask('整体进展如何')
  assert.match(old.answer!, /业务结果未知/)
  await post(app.url, replayBatch(true))
  const before = productionRows(app.dir)
  const history = await ask('请核对上一次回信当时的进展，不要报最新数据', old.id)
  assert.match(history.answer!, /当时/)
  assert.ok(history.answer!.includes(old.answer!))
  assert.doesNotMatch(history.answer!, /通过 258/)
  const earlier = await ask('上次回信里的进展是多少？', old.id)
  assert.ok(earlier.answer!.includes(old.answer!))
  assert.doesNotMatch(earlier.answer!, /通过 258/)
  assert.equal(requestCount(app.dir), 1)
  const current = await ask('上次回信后，现在进展如何？', history.id)
  assert.match(current.answer!, /通过 258/)
  assert.deepEqual(productionRows(app.dir), before)
})

test('每次刷新当前事实；原回信保留旧版，历史回答和普通闲聊不反复注入', { timeout: 35000 }, async t => {
  const { app, post } = await replayLab()
  t.after(app.close)
  const { ask } = conversation(t, app)
  const old = await ask('整体进展如何')
  assert.match(old.answer!, /业务结果未知/)
  await post(app.url, replayBatch(true))
  const before = productionRows(app.dir)
  let parent = old
  for (let i = 1; i < 30; i++) {
    parent = await ask(i === 1 ? '详细点，错误结论演练' : '整体进展如何', parent.id)
    assert.match(parent.answer!, /通过 258/)
    assert.doesNotMatch(parent.answer!, /98%|已经发布|已经安排重发/)
  }
  const wire = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n')
  assert.equal(wire.length, 30)
  const metrics = wire.map(line => {
    const { messages, tools } = JSON.parse(line)
    const input = JSON.stringify({ messages, tools })
    const estimatedInputTokens = estimateTokens({ role: 'user', content: input, timestamp: 0 })
    const factsBytes = Buffer.byteLength(messages[0].content.split('本轮工作事实：')[1])
    assert.equal(line.split('本轮工作事实：').length, 2)
    assert.equal(line.split('用两句短话说明证据的局限和建议').length, 2, '解释格式只随当前请求发送一次')
    assert.ok(factsBytes <= 4096)
    return { factsBytes, totalRequestBytes: Buffer.byteLength(line), inputBytes: Buffer.byteLength(JSON.stringify(messages)),
      toolsBytes: tools ? Buffer.byteLength(JSON.stringify(tools)) : 0, estimatedInputTokens }
  })
  t.diagnostic(JSON.stringify({ metrics, replyBytes: Buffer.byteLength(parent.answer!) }))
  const letters: Mail[] = await app.request('/mail')
  assert.equal(letters.at(-1)!.answer, old.answer)
  const chat = await ask('早上好', parent.id)
  assert.doesNotMatch(JSON.stringify(calls(app.dir).at(-1)!.messages), /本轮工作事实：|通过 258|关联执行 993/)
  assert.doesNotMatch(chat.answer!, /通过 258|工作台记录/)
  assert.deepEqual(productionRows(app.dir), before)
})

test('真实压缩、重启与丢失叶节点后重新定位；不把选中的工作加入管理操作', { timeout: 35000 }, async t => {
  const app = await launch()
  t.after(app.close)
  seedOwner(app.dir)
  const { ask } = conversation(t, app)
  const first = await ask('整体进展如何')
  const a = await ask('早期标记' + 'a'.repeat(30000), first.id)
  const b = await ask('近期标记' + 'b'.repeat(50000), a.id)
  await app.request(`/live/mail/${b.id}/compact`, {})
  const follow = await ask('说详细点', b.id)
  assert.equal(follow.sessionId, first.sessionId)
  const wire = JSON.stringify(calls(app.dir).at(-1)!.messages)
  assert.match(wire, /模拟摘要：早期核对完毕/)
  assert.match(wire, /本人署名成功 504/)
  assert.match(follow.answer!, /关联执行 993/)
  await app.close()
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  db.prepare('UPDATE mail SET sessionLeaf=NULL WHERE id=?').run(follow.id)
  db.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const rebuilt = await conversation(t, next).ask('我问的是你自己', follow.id)
  assert.equal(rebuilt.sessionMode, 'rebuild')
  assert.match(rebuilt.answer!, /本人署名成功 504/)
  const request = JSON.stringify(calls(next.dir).at(-1)!.messages)
  assert.equal(request.split('本人署名成功 504').length, 2)
  assert.match((await conversation(t, next).ask('核对现行工作 task_get 7', rebuilt.id)).answer!, /只可操作/)
})

test('模型发起逐条查证时责任已转交，下一次请求不能再读上一任的工作事实', { timeout: 25000 }, async t => {
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  let calls = 0
  const app = await launch(undefined, { beforeReply: async () => {
    if (calls++ === 0) { started.resolve(); await resume.promise }
  } })
  t.after(() => { resume.resolve(); return app.close() })
  seedOwner(app.dir)
  const { ask } = conversation(t, app)
  const pending = ask('整体进展如何？请逐条查证执行记录，列出出处')
  await started.promise
  const task = (await app.request('/tasks')).find((task: { id: number }) => task.id === 7)
  await app.request('/tasks/7/team', { revision: task.teamChanges.at(-1).id, ownerAgentId: 4, participantIds: [] })
  resume.resolve()
  const reply = await pending
  assert.match(reply.answer!, /已变化/)
  const wire = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n')
  assert.match(wire[0], /关联执行 993/)
  for (const request of wire.slice(1)) assert.doesNotMatch(request, /本轮工作事实：|本人署名成功|关联执行 993/)
})

test('排队和生成期间转回原人，旧依据都不能发布', { timeout: 25000 }, async t => {
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  const app = await launch(undefined, { beforeReply: () => { started.resolve(); return resume.promise } })
  t.after(() => { resume.resolve(); return app.close() })
  seedOwner(app.dir)
  const { queue, finish } = conversation(t, app)
  const transfer = async (ownerAgentId: number) => {
    const task = (await app.request('/tasks')).find((task: { id: number }) => task.id === 7)
    await app.request('/tasks/7/team', { revision: task.teamChanges.at(-1).id, ownerAgentId, participantIds: [] })
  }
  const queued = await queue('整体进展如何')
  await transfer(4)
  await transfer(1)
  const stale = await finish(queued.id)
  assert.match(stale.answer!, /已变化/)
  assert.equal(requestCount(app.dir), 0)
  const writing = await queue('整体进展如何')
  const pending = finish(writing.id)
  await started.promise
  await transfer(4)
  await transfer(1)
  resume.resolve()
  const result = await pending
  assert.match(result.answer!, /已变化/)
  assert.doesNotMatch(result.answer!, /本人署名|993/)
})
