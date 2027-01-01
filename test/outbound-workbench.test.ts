import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { launch, prepare, waitRun } from './fixture.ts'

async function waitFor<T>(read: () => Promise<T | undefined>) {
  for (let i = 0; i < 250; i++) {
    const value = await read()
    if (value) return value
    await delay(20)
  }
  throw Error('等待回环请求或工具事件超时')
}

test('单工位单来源，同一成员在模型流结束后、工具仍等待时答完独立咨询', { timeout: 20000 }, async t => {
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const app = await launch(undefined, {
    preload: new URL('data:text/javascript,process.env.SWITCHBOARD_MODEL_LIMIT="1";process.env.SWITCHBOARD_SLOTS="1"'),
    async beforeReply() { started.resolve(); await finish.promise },
  })
  t.after(async () => { finish.resolve(); await app.close() })
  const { agentId } = await prepare(app)
  const { request } = app
  const log = () => readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n')
  const { id } = await request('/tasks', { goal: '内置管理测试，添加维护员并验证' })
  const run = await request(`/tasks/${id}/runs`, { agentId, requestId: 'production' })
  await started.promise
  const letter = await request('/mail', { agentId, requestId: 'question', question: '先聊聊' })
  await request(`/mail/${letter.id}/wake`, {})
  const usage = () => request(`/usage/mail/${letter.id}`)
  await waitFor(async () => log().length > 1 || (await usage()).requests?.some((r: {state: string}) => r.state === 'waiting'))
  assert.equal(log().length, 1)
  finish.resolve()
  const pending = await waitFor(async () => (await request('/desk')).approvals?.[0])
  const reply = await waitFor(async () => (await request('/mail')).find((m: { id: number; status: string }) =>
    m.id === letter.id && m.status === 'succeeded'))
  assert.ok(reply.answer)
  assert.equal((await request('/desk')).approvals[0].id, pending.id)
  assert.equal((await usage()).requests.length, 1)
  assert.equal(log().length, 3) // Two turns to discover and invoke the tool, plus one private reply.
  const later = await request('/mail', { agentId, requestId: 'during-tool', question: '这次只解释条款。' })
  await request(`/mail/${later.id}/wake`, {})
  await waitFor(async () => (await request('/mail')).find((m: { id: number; status: string }) =>
    m.id === later.id && m.status === 'succeeded'))
  assert.equal((await request('/desk')).approvals[0].id, pending.id)
  assert.equal(log().length, 4)
  await request('/approvals/' + pending.id, { approved: true })
  const done = await waitRun(app, run.id, r => r.status === 'succeeded')
  assert.match(done.output, /模拟回报/)
  const work = await request(`/usage/run/${run.id}`)
  assert.equal(log().length, work.requests.length + 3) // Two private replies and one trial.
  assert.ok(work.requests.every((r: { state: string }) => r.state === 'finished'))
})
