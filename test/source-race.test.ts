import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import test from 'node:test'
import { calls, launch, serve, temporaryRoot, waitRun } from './fixture.ts'

test('同一工位释放时，来源解析不改变解阻先行和承诺轮转', { timeout: 18000 }, async t => {
  const release = Promise.withResolvers<void>()
  const preload = new URL(`data:text/javascript,process.env.SWITCHBOARD_SLOTS='1';process.env.SWITCHBOARD_MODEL_LIMIT='1'`)
  const app = await launch(undefined, { preload, beforeReply: () => release.promise })
  t.after(async () => { release.resolve(); await app.close() })
  const { request } = app
  const { id: agentId } = await request('/agents', { name: '甲', role: '核实', provider: 'lab', model: 'scout' })
  async function start(goal: string, priority: string) {
    const task = await request('/tasks', { goal, priority })
    return (await request(`/tasks/${task.id}/runs`, { requestId: goal, agentId })).id
  }
  await start('核实占位', '普通')
  await t.waitFor(() => assert.equal(calls(app.dir).length, 1))
  const background = await start('核实后台', '低')
  await start('核实解阻甲', '高')
  await start('核实承诺', '普通')
  await start('核实解阻乙', '高')
  release.resolve()
  await t.waitFor(() => assert.equal(calls(app.dir).length, 5), { timeout: 12000 })
  await waitRun(app, background, run => run.status === 'succeeded')
  const order = calls(app.dir).map(c => c.input.match(/核实(占位|后台|解阻甲|承诺|解阻乙)/)?.[1])
  assert.deepEqual(order, ['占位', '解阻甲', '承诺', '解阻乙', '后台'])
})

for (const shared of [false, true]) test(`同源两项在首包前同时派发，另一来源可用${shared ? '等待者的设备' : '第二个工位'}`, { timeout: 20000 }, async t => {
  const dir = temporaryRoot('source-race-')
  const agentDir = join(dir, 'agent')
  mkdirSync(agentDir)
  const release = Promise.withResolvers<void>()
  const arrivals: string[] = []
  let active = 0, peak = 0
  async function endpoint(name: string) {
    const server = createServer(async (req, res) => {
      const { model } = await json(req) as { model: string }
      arrivals.push(`${name}/${model}`)
      if (name === 'A') {
        peak = Math.max(peak, ++active)
        res.once('finish', () => active--)
        if (arrivals.length === 1) await release.promise
      }
      const choices = [{ index: 0, delta: { role: 'assistant', content: model }, finish_reason: 'stop' }]
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify({ object: 'chat.completion.chunk', model, choices })}\n\ndata: [DONE]\n\n`)
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { release.resolve(); server.closeAllConnections(); server.close() })
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    return `http://127.0.0.1:${address.port}/v1`
  }
  const baseUrl = await endpoint('A')
  const models = [{ id: 'one' }, { id: 'two' }, { id: 'free', baseUrl: await endpoint('B') }]
  const lab = { api: 'openai-completions', baseUrl, apiKey: 'synthetic', models }
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { lab } }))
  const preload = new URL(`data:text/javascript,process.env.SWITCHBOARD_SLOTS='${shared ? 3 : 2}';process.env.SWITCHBOARD_MODEL_LIMIT='1'`)
  const app = await serve(dir, agentDir, true, false, undefined, preload)
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }) })
  const { request } = app
  const jobs = []
  for (const { id } of models) {
    const agent = await request('/agents', { name: id, role: '核实', provider: 'lab', model: id })
    const task = await request('/tasks', { goal: `核实 ${id}` })
    jobs.push(async (device: string) => (await request(`/tasks/${task.id}/runs`, {
      requestId: id, agentId: agent.id, exclusive: shared ? [device] : undefined,
    })).id as string)
  }
  const usage = async (id: string) => (await request(`/usage/run/${id}`)).requests
  const runs = await Promise.all([jobs[0]('甲'), jobs[1]('乙')])
  assert.deepEqual(arrivals, [], '两项都要在首包前提交')
  await t.waitFor(() => assert.equal(arrivals.length, 1), { timeout: 5000 })
  const first = arrivals[0] === 'A/one' ? 0 : 1
  const next = 1 - first
  await t.waitFor(async () => assert.equal((await usage(runs[next]))[0]?.state, 'waiting'), { timeout: 5000 })
  const [ticket] = await usage(runs[next])
  assert.equal(ticket.sentAt, null)
  const free = await jobs[2](next === 0 ? '甲' : '乙')
  await waitRun(app, free, run => run.status === 'succeeded', 5000)
  assert.deepEqual(arrivals, [`A/${models[first].id}`, 'B/free'])
  assert.equal(active, 1)
  const queued = await waitRun(app, runs[next], run => !!run.modelQueued)
  assert.equal(queued.slot?.busy, 1)
  assert.equal(queued.promptDeliveryState, 'unsent')
  assert.equal(queued.sessionId, null)
  release.resolve()
  for (const id of runs) await waitRun(app, id, run => run.status === 'succeeded')
  assert.equal(peak, 1)
  assert.deepEqual(arrivals, [`A/${models[first].id}`, 'B/free', `A/${models[next].id}`])
  for (const id of [...runs, free]) {
    const attempts = await usage(id)
    assert.equal(attempts.length, 1)
    assert.equal(attempts[0].state, 'finished')
    if (id === runs[next]) assert.equal(attempts[0].attemptId, ticket.attemptId)
  }
  t.diagnostic(JSON.stringify({ arrivals, peak }))
})
