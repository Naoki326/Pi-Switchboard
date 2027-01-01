import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { historicalDeliveries } from './historical-deliveries.ts'
import { calls, launch, prepare } from './fixture.ts'
import type { Mail } from '../src/mail.ts'

test('私聊逐项核对版本和消息范围，同号换材料拒绝，不建工作', { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const old = await app.request('/mail', { agentId, requestId: 'old', question: '内部。只摘这里。邻句。' })
  const { artifactId, versionId } = await app.request('/artifacts', { requestId: 'v1', title: '报价', text: '条款\n条款\n退出期为十二天' })
  const doc = { kind: 'document', artifactId, versionId, sectionId: 'body', blockId: 'text', start: 3, excerpt: '条款' }
  const clip = { kind: 'message', mailId: old.id, part: 'question', start: 3, excerpt: '只摘这里。' }
  const send = (references: unknown[]) => fetch(app.url + '/api/mail', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: 'consult', agentId, question: '核对', context: { references } }),
  })
  const first = await send([doc, clip])
  assert.equal(first.status, 200)
  const mail: Mail = await first.json()
  assert.deepEqual(mail.context, { references: [doc, clip] })
  assert.deepEqual(await (await send([doc, clip])).json(), mail)
  assert.equal((await send([clip, doc])).status, 409)
  for (const extra of [{ ...doc, artifactId: crypto.randomUUID() }, { ...doc, start: 99 }, { ...doc, start: -1 },
    { ...doc, blockId: 'none' }, { ...doc, author: '他人' }, { ...doc, path: '../' }, { ...clip, part: 'answer' },
    { ...clip, excerpt: '改写' }, { kind: 'member', agentId, excerpt: '伪造' }, { kind: 'work', taskId: 5, excerpt: '伪造' }]) {
    assert.equal((await send([doc, extra])).status, 400)
  }
  assert.deepEqual(await app.request('/tasks'), [])
  assert.deepEqual(calls(app.dir), [])
})

test('同一负责人按新引用切换工作，只读核对原件并回指另一处', { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  for (const goal of ['甲的旧进度', '乙的进度']) {
    const { id } = await app.request('/tasks', { goal })
    await app.request(`/tasks/${id}/team`, { revision: 0, ownerAgentId: agentId, participantIds: [] })
  }
  async function ask(question: string, context: object, replyTo?: number) {
    const { id } = await app.request('/mail', { agentId, requestId: crypto.randomUUID(), question, context, replyTo })
    await app.request(`/mail/${id}/wake`, {})
    return t.waitFor(async () => {
      const latest = (await app.request('/mail'))[0]
      assert.equal(latest.status, 'succeeded', latest.error)
      return latest
    }, { timeout: 9000 })
  }
  const prior = await ask('进度呢？', { taskId: 1 })
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  try {
    const now = new Date().toISOString()
    db.prepare(`INSERT INTO runs(id, requestId, taskId, executor, agentId, startedAt, endedAt, status, output, evidence)
      VALUES ('proof','proof',2,'北辰',?,?,?,'succeeded','交付','复算通过')`).run(agentId, now, now)
    historicalDeliveries(db, ['proof'])
  } finally { db.close() }
  const proof = { kind: 'evidence', taskId: 2, runId: 'proof', part: 'evidence', start: 0, excerpt: '复算通过' }
  await ask('进度呢？', { references: [proof] }, prior.id)
  const facts = JSON.stringify(calls(app.dir).at(-1)!.messages[0])
  assert.match(facts, /本轮工作事实：.*乙的进度/)
  assert.doesNotMatch(facts, /甲的旧进度/)
  const both = await ask('进度呢？', { references: [proof, { kind: 'work', taskId: 1, excerpt: '甲的旧进度' }] }, prior.id)
  assert.match(both.answer, /哪一项/)
  const { artifactId, versionId } = await app.request('/artifacts', { title: '条款', text: '月付\n退出期为九天', requestId: 'terms' })
  const doc = { kind: 'document', artifactId, versionId, sectionId: 'body', blockId: 'text', start: 0, excerpt: '月付' }
  const work = { kind: 'work', taskId: 2, excerpt: '乙的进度' }
  const reply = await ask('进度呢？查原稿的退出期', { references: [work, doc] }, prior.id)
  const last = JSON.parse(readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n').at(-1)!)
  const system = JSON.stringify(last.messages[0])
  assert.match(system, /本轮工作事实：.*乙的进度/)
  assert.doesNotMatch(system, /甲的旧进度/)
  assert.deepEqual(last.tools.map((tool: { function: { name: string } }) => tool.function.name).sort(),
    ['cite_reference', 'read_owner_evidence', 'read_reference', 'read_work_records'])
  assert.deepEqual(reply.citations, [{ ...doc, start: 3, excerpt: '退出期为九天' }])
  const ambiguous = await ask('进度呢？', { references: [work, { ...work, taskId: 1, excerpt: '甲的旧进度' }] }, reply.id)
  assert.match(ambiguous.answer, /哪一项/)
  assert.equal((await app.request('/tasks')).length, 2)
})

test('成员读取本分支原件，回指另一处，越界不留链接', { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const exit = '退出期为' + crypto.randomUUID()
  const { artifactId, versionId } = await app.request('/artifacts', { requestId: 'v1', title: '报价', text: '条款\n' + exit })
  const doc = { kind: 'document', artifactId, versionId, sectionId: 'body', blockId: 'text', start: 0, excerpt: '条款' }
  async function ask(question: string) {
    const { id } = await app.request('/mail', { requestId: crypto.randomUUID(), agentId, question, context: { references: [doc] } })
    await app.request(`/mail/${id}/wake`, {})
    return t.waitFor(async () => {
      const answer = (await app.request('/mail'))[0]
      assert.equal(answer.status, 'succeeded', answer.error)
      return answer
    }, { timeout: 10000 })
  }
  const reply = await ask('查原稿的退出期')
  assert.ok(!calls(app.dir)[0].input.includes(exit))
  assert.equal(reply.answer, exit)
  assert.deepEqual(reply.citations, [{ ...doc, start: 3, excerpt: exit }])
  const invalid = await ask('越界回指')
  assert.match(invalid.answer, /选段与原件不符/)
  assert.equal(invalid.citations, undefined)
  assert.deepEqual(await app.request('/tasks'), [])
})
