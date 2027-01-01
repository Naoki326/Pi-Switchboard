import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import type { LiveView } from '../src/live.ts'
import type { Mail } from '../src/mail.ts'

async function gated(t: TestContext) {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const app = await launch(undefined, { beforeReply: async () => { entered.resolve(); await release.promise } })
  t.after(async () => { release.resolve(); await app.close() })
  const { agentId } = await prepare(app)
  const send = async (question: string, replyTo?: number, turn?: object) => {
    const { id } = await app.request('/mail', { question, replyTo, turn, agentId, requestId: crypto.randomUUID() })
    await app.request(`/mail/${id}/wake`, {})
    return id as number
  }
  const finished = (id: number, status = 'succeeded') => t.waitFor(async () => {
    const mail = (await app.request('/mail') as Mail[]).find(m => m.id === id)!
    assert.equal(mail.status, status, mail.error ?? undefined)
    return mail
  }, { timeout: 10000 })
  return { ...app, entered: entered.promise, release: release.resolve, agentId, send, finished }
}

test('私聊入队至会话就绪之间有只读等待状态，不把准备中的咨询当成丢失', { timeout: 12000 }, async t => {
  const app = await gated(t)
  const { id } = await app.request('/mail', { agentId: app.agentId, requestId: crypto.randomUUID(), question: '核对进展' })
  const path = `/live/mail/${id}`
  const queued: LiveView = await app.request(path)
  assert.equal(queued.phase, '等待处理')
  assert.equal(queued.canSend, false)
  assert.equal(queued.done, false)
  assert.equal(queued.text, '')
  assert.equal(calls(app.dir).length, 0)
  const absent = await fetch(app.url + '/api/live/mail/99999', { signal: AbortSignal.timeout(2000) })
  assert.equal(absent.status, 404)
  await app.request(`/mail/${id}/wake`, {})
  await app.entered
  app.release()
  await app.finished(id)
  assert.equal((await app.request(path)).done, true)
  assert.equal(calls(app.dir).length, 1)
})

for (const kind of ['mail','run']) test(`执行中纠正、排队按 SDK 顺序送达，重复提交不重复投递 · ${kind}`, { timeout: 25000 }, async t => {
  const app = await gated(t)
  const task = await app.request('/tasks', { goal: '调查等待时间' })
  const id = kind === 'mail' ? await app.send('仅比较') : (await app.request(`/tasks/${task.id}/runs`, {
    agentId: app.agentId, requestId: 'start',
  })).id
  await app.entered
  const endpoint = `/live/${kind}/${id}`
  const stream = await fetch(app.url + '/api' + endpoint + '/stream', { signal: AbortSignal.timeout(10000) })
  assert.match(stream.headers.get('content-type')!, /text\/event-stream/)
  const events = stream.text()
  const steer = { mode: 'steer', requestId: 's', text: '只看首屏' }
  await app.request(endpoint, { mode: 'followUp', requestId: 'f', text: '再列证据' })
  await app.request(endpoint, steer)
  await app.request(endpoint, steer)
  await assert.rejects(app.request(endpoint, { ...steer, text: '改写' }))
  app.release()
  if (kind === 'mail') await app.finished(id)
  else await waitRun(app, id, r => r.status === 'succeeded')
  const view: LiveView = await app.request(endpoint)
  assert.equal(view.done, true)
  assert.match(await events, /只看首屏/)
  assert.deepEqual(view.notes.filter(note => note.requestId).map(note => note.state), ['sent','sent'])
  const requests = calls(app.dir)
  assert.equal(requests.length, 3)
  assert.match(requests[1].input, /只看首屏/)
  assert.match(requests[2].input, /再列证据/)
  await assert.rejects(app.request(endpoint, steer))
  const stats = await app.request(`/usage/${kind}/${id}`)
  const turns = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n').map(line => {
    const { messages } = JSON.parse(line)
    return messages.at(-1).role === 'tool' ? messages.at(-2).tool_calls[0].function.name : messages.at(-1).role
  })
  assert.deepEqual(turns, kind === 'run'
    ? ['user', 'user', 'submit_delivery', 'user', 'submit_delivery']
    : ['user', 'user', 'user'])
  assert.equal(stats.single.replies, turns.length)
  assert.equal(!!stats.task, kind === 'run')
})

test('停止时保留未送达的提示，不重放；指定新模型和压缩只影响所选分支', { timeout: 25000 }, async t => {
  const app = await gated(t)
  const id = await app.send('暂停测试')
  await app.entered
  await app.request(`/live/mail/${id}`, { mode: 'followUp', requestId: 'later', text: '不得重放' })
  await app.request(`/mail/${id}/stop`, {})
  await app.finished(id, 'stopped')
  app.release()
  assert.equal((await app.request(`/live/mail/${id}`)).notes[0].state, 'unknown')
  const first = await app.finished(await app.send('另开对话'))
  const compact = `/live/mail/${first.id}/compact`
  await app.request(compact, {})
  assert.equal((await app.request(compact)).scheduled, true)
  const child = await app.finished(await app.send('简要说明', first.id, { model: { provider: 'lab', model: 'lead' }, thinking: 'low' }))
  assert.equal(child.model, 'lead')
  assert.equal((await app.request(compact)).scheduled, false)
  assert.ok((await app.request(`/live/mail/${child.id}`)).notes.some((n: {label:string}) => n.label.includes('压缩')))
  const last = await app.finished(await app.send('继续', child.id))
  assert.equal(last.model, 'scout')
  assert.doesNotMatch(JSON.stringify(calls(app.dir).at(-1)), /不得重放/)
})
