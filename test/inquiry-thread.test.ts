import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { contentDigest } from '../src/artifacts/store.ts'
import type { Mail } from '../src/mail.ts'
import type { Task } from '../src/model.ts'
import { assignOwner, codeId, revision, seed } from './artifact-fixture.ts'
import { calls, launch } from './fixture.ts'

async function setup(t: TestContext) {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const owner = await assignOwner(app)
  const { request } = app
  const answered = (id: number): Promise<Mail> => t.waitFor(async () => {
    const letter = (await request('/mail') as Mail[]).find(m => m.id === id)!
    assert.equal(letter.status, 'succeeded', letter.error ?? undefined)
    return letter
  }, { timeout: 10000 })
  async function ask(runId: string, question: string, replyTo?: number) {
    const { id } = await request('/tasks/1/inquiry', { runId, question, replyTo, requestId: crypto.randomUUID() })
    return answered(id)
  }
  const work = async () => (await request('/tasks') as Task[]).map(({ consultations, ...task }) => task)
  return { ...app, ask, answered, owner, work }
}

test('按交付核验选段，重放不换段，分支继承原文而非交付说明', async t => {
  const { request, dir, answered, ask } = await setup(t)
  const db = new DatabaseSync(join(dir, 'board.sqlite'))
  t.after(() => db.close())
  const manifest = JSON.stringify({ formatVersion: 1, title: '稿件', assets: [], sections: [
    { id: 'last', title: '末段', blocks: [{ id: 'rule', kind: 'code', text: '首行\r\n末行原文' }] },
  ] })
  db.prepare(`INSERT INTO artifacts SELECT id,taskId,cycle,executor,NULL,revision,?,? FROM runs WHERE id='report'`)
    .run(manifest, contentDigest(manifest))
  const range = { kind: 'code', startLine: 2, endLine: 2 }
  const anchor = { runId: 'report', sectionId: 'last', blockId: 'rule', range }
  const send = (anchor: unknown, requestId = 'fixed') => request('/tasks/1/inquiry', { question: '解释', runId: 'report', requestId, anchor })
  for (const bad of [null, { runId: codeId }, { sectionId: 'missing' }, { blockId: 'other' }, { range: { ...range, kind: 'text' } },
    { range: { ...range, endLine: 3 } }, { range: { ...range, startLine: 0 } }, { excerpt: '伪造' }]) {
    await assert.rejects(send(bad && { ...anchor, ...bad }), /片段/)
  }
  const first = await send(anchor)
  assert.deepEqual((await answered(first.id)).anchor, anchor)
  assert.deepEqual(await send({ range, blockId: 'rule', sectionId: 'last', runId: 'report' }), first)
  const other = { ...anchor, range: { ...range, startLine: 1, endLine: 1 } }
  await assert.rejects(send(other), /已提交/)
  await answered((await send(other, 'different')).id)
  assert.match(calls(dir).at(-1)!.input, /首行/)
  assert.deepEqual((await ask('report', '接着解释', first.id)).anchor, anchor)
  const history = JSON.stringify(calls(dir).at(-1)!.messages)
  assert.match(history, /末行原文/)
  assert.doesNotMatch(history, /首行|两种导出格式/)
  assert.equal(calls(dir).length, 3)
  assert.equal((await request('/mail')).length, 3)
})

test('验收后只沿原追问分支解释，另一话题、同人其他交付与私聊互不带入', async t => {
  const { ask, answered, dir, request, work } = await setup(t)
  const first = await ask(codeId, '首问标记：哪一步失败？')
  await request('/tasks/1/accept', { runId: codeId, revision: revision.tree })
  const before = await work()
  await ask(codeId, '同版新话题')
  await ask('report', '另一份报告')
  const direct = await request('/mail', { requestId: 'direct', agentId: 1, question: '私聊标记' })
  await request(`/mail/${direct.id}/wake`, {})
  await answered(direct.id)
  for (const { messages } of calls(dir).slice(1)) assert.doesNotMatch(JSON.stringify(messages), /首问标记/)
  const second = await ask(codeId, '刚才说的失败如何复现？', first.id)
  assert.equal(second.replyTo, first.id)
  assert.equal(second.agentId, first.agentId)
  assert.equal(second.runId, codeId)
  assert.equal(second.taskId, 1)
  const { input, messages } = calls(dir).at(-1)!
  assert.equal(second.sessionId, first.sessionId)
  const full = messages.map((m: { content: string }) => m.content).join('\n')
  assert.ok(full.includes(revision.tree) && full.includes('交付说明：修复导出'))
  assert.ok(full.includes(first.question) && full.includes(first.answer!) && input.endsWith(second.question))
  assert.ok(!input.includes(first.question))
  assert.doesNotMatch(JSON.stringify(messages), /同版新话题|另一份报告|两种导出格式不兼容|私聊标记/)
  await ask(codeId, '另一分支', first.id)
  await ask(codeId, '上线工作 #1', second.id)
  const last = calls(dir).at(-1)!
  assert.ok(last.messages.some((m: { content: string }) => m.content === second.answer) && last.input.includes('上线工作 #1'))
  assert.doesNotMatch(JSON.stringify(last.messages), /另一分支/)
  const payload = JSON.parse(readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').at(-1)!)
  assert.ok((payload.tools ?? []).every((tool: { function: { name: string } }) => tool.function.name === 'codemode'))
  assert.deepEqual(await work(), before)
})

test('追问不能换交付、改接私聊或凭相同请求编号串到另一话题；交付人失效不转投', async t => {
  const { request, ask, answered, owner, dir } = await setup(t)
  const first = await ask(codeId, '首次失败原因？')
  const other = await ask(codeId, '第二个话题')
  const direct = await request('/mail', { agentId: 1, requestId: 'private', question: '另聊' })
  await request(`/mail/${direct.id}/wake`, {})
  await answered(direct.id)
  const question = '还有哪些证据？'
  await assert.rejects(ask('report', question, first.id), /同一份交付/)
  await assert.rejects(ask(codeId, question, direct.id), /原交付人/)
  await assert.rejects(request('/mail', { agentId: 1, requestId: 'mix', replyTo: first.id, question }), /独立邮件/)
  const send = (replyTo: number) => request('/tasks/1/inquiry', { requestId: 'again', runId: codeId, question, replyTo })
  const sent = await send(first.id)
  await answered(sent.id)
  assert.deepEqual(await send(first.id), sent)
  await assert.rejects(send(other.id), /已提交/)
  await request('/agents/1/delete', {})
  await assert.rejects(request('/tasks/1/inquiry', {
    requestId: 'gone', runId: codeId, question, replyTo: sent.id, agentId: owner.id,
  }), /交付人已不可用/)
  assert.equal((await request('/mail')).length, 4)
  assert.equal(calls(dir).length, 4)
})
