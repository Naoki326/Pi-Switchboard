import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { calls, launch, prepare, temporaryRoot, waitRun } from './fixture.ts'
import { simulator } from './provider.ts'
import type { LiveView } from '../src/live.ts'
import type { Mail } from '../src/mail.ts'

function wire(dir: string) {
  return readFileSync(join(dir, 'requests.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
}

async function secondSource(t: TestContext, dir: string) {
  const otherDir = temporaryRoot('live-other-')
  const second = await simulator(otherDir)
  t.after(second.close)
  const models = join(dir, 'pi-config', 'models.json')
  const config = JSON.parse(readFileSync(models, 'utf8'))
  const other = JSON.parse(readFileSync(join(second.agentDir, 'models.json'), 'utf8')).providers.lab
  const reason = other.models.find((m: { id: string }) => m.id === 'reason')
  assert.equal(reason?.reasoning, true)
  assert.notEqual(other.baseUrl, config.providers.lab.baseUrl)
  config.providers.lab.models.push({ ...reason, id: 'other-reason', baseUrl: other.baseUrl })
  writeFileSync(models, JSON.stringify(config))
  return otherDir
}

async function gated(t: TestContext) {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const app = await launch(undefined, { beforeReply: async () => { entered.resolve(); await release.promise } })
  t.after(async () => { release.resolve(); await app.close() })
  const { agentId } = await prepare(app, app.project, 'reason')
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

for (const kind of ['mail','run']) test(`执行中纠正、排队按 Pi 顺序送达，重复提交不重复投递 · ${kind}`, { timeout: 25000 }, async t => {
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
  const pending: LiveView = await app.request(endpoint)
  assert.deepEqual(pending.notes.filter(n => n.requestId).map(n => [n.requestId, n.state]), [['f', 'waiting'], ['s', 'waiting']])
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
  const turns = wire(app.dir).map(({ messages }) => {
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
  const secondDir = await secondSource(t, app.dir)
  const id = await app.send('暂停测试')
  await app.entered
  await app.request(`/live/mail/${id}`, { mode: 'followUp', requestId: 'later', text: '不得重放' })
  await app.request(`/mail/${id}/stop`, {})
  await app.finished(id, 'stopped')
  app.release()
  const stopped: LiveView = await app.request(`/live/mail/${id}`)
  assert.equal(stopped.done, true)
  assert.deepEqual(stopped.notes.map(n => [n.requestId, n.detail, n.state]), [['later', '不得重放', 'unknown']])
  assert.equal(wire(app.dir).length, 1)
  assert.match(calls(app.dir)[0].input, /暂停测试/)

  const first = await app.finished(await app.send('另开对话：原始报价' + 'a'.repeat(30000)))
  const middle = await app.finished(await app.send('较近报价' + 'b'.repeat(50000), first.id))
  const compact = `/live/mail/${middle.id}/compact`
  await app.request(compact, {})
  assert.equal((await app.request(compact)).scheduled, true)
  const child = await app.finished(await app.send('简要说明', middle.id, { thinking: 'low' }))
  assert.equal(child.sessionMode, 'resume')
  assert.equal(child.sessionId, middle.sessionId)
  assert.equal((await app.request(compact)).scheduled, false)
  const view: LiveView = await app.request(`/live/mail/${child.id}`)
  assert.ok(view.notes.some(n => n.label === '上下文压缩' && n.detail === '已完成'))
  assert.equal((await app.request(`/usage/mail/${child.id}`)).single.compactions, 1)
  const compressed = wire(app.dir).at(-1)
  assert.equal(compressed.model, 'reason')
  assert.equal(compressed.reasoning_effort, 'low')
  assert.match(JSON.stringify(compressed.messages), /模拟摘要：早期核对完毕.*简要说明/s)

  const original = await app.finished(await app.send('旧枝私有记录', first.id))
  assert.equal(original.sessionMode, 'fork')
  assert.notEqual(original.sessionId, child.sessionId)
  const branch = JSON.stringify(calls(app.dir).at(-1)!.messages)
  assert.match(branch, /原始报价/)
  assert.doesNotMatch(branch, /较近报价|简要说明|模拟摘要/)

  assert.equal(wire(secondDir).length, 0)
  const beforeSwitch = wire(app.dir).length
  const pending = `/live/mail/${child.id}/compact`
  await app.request(pending, {})
  const changed = await app.finished(await app.send('换源复核', child.id,
    { model: { provider: 'lab', model: 'other-reason' }, thinking: 'low' }))
  assert.equal(changed.model, 'other-reason')
  assert.equal(changed.sessionMode, 'rebuild')
  assert.notEqual(changed.sessionId, child.sessionId)
  assert.ok(changed.recovery)
  assert.equal((await app.request(pending)).scheduled, true)
  assert.equal(wire(app.dir).length, beforeSwitch)
  const sourceRequests = wire(secondDir)
  assert.equal(sourceRequests.length, 1)
  const [switched] = sourceRequests
  assert.equal(switched.model, 'other-reason')
  assert.equal(switched.reasoning_effort, 'low')
  assert.deepEqual(switched.messages.map((m: { role: string }) => m.role), ['system', 'user'])
  assert.match(calls(secondDir)[0].input, /原问题：简要说明.*换源复核/s)
  assert.doesNotMatch(JSON.stringify(switched.messages), /旧枝私有记录|模拟摘要|不得重放/)

  const last = await app.finished(await app.send('继续', changed.id))
  assert.equal(last.model, 'reason')
  assert.equal(last.sessionMode, 'rebuild')
  assert.equal(wire(secondDir).length, 1)
  const requests = wire(app.dir)
  const restored = requests[beforeSwitch]
  assert.equal(restored.model, 'reason')
  assert.equal(restored.reasoning_effort, requests[0].reasoning_effort)
  assert.match(JSON.stringify(restored.messages), /原问题：换源复核.*本次问题：继续/s)
  assert.doesNotMatch(JSON.stringify(restored.messages), /旧枝私有记录|模拟摘要/)
  assert.doesNotMatch(JSON.stringify(requests), /不得重放/)
})
