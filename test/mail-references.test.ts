import assert from 'node:assert/strict'
import test from 'node:test'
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
