import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import test from 'node:test'
import { serve, temporaryRoot, waitRun } from './fixture.ts'
import { poll } from './workbench-fixture.ts'

test('试单和执行成功后解锁即关服，保留各自上报的用量', { timeout: 15000 }, async t => {
  const dir = temporaryRoot('usage-shutdown-')
  const args = { server: 'pi-switchboard', tool: 'agent_create', args: {
    name: '编校', role: '校对', instructions: '核对', trial: '试单',
  } }
  const call = { index: 0, id: 'call_1', type: 'function', function: { name: 'mcp_call', arguments: JSON.stringify(args) } }
  const received: string[] = []
  let receipt = ''
  const server = createServer(async (req, res) => {
    const body = await json(req) as { messages: { content: unknown; role: string }[] }
    const last = body.messages.at(-1)!
    const trial = last.content === '试单'
    const start = !trial && last.role === 'user'
    received.push(trial ? 'trial' : last.role)
    if (last.role === 'tool') receipt = String(last.content)
    const delta = start ? { tool_calls: [call] } : { content: trial ? '拟稿' : '收到' }
    const usage = trial ? { prompt_tokens: 100, completion_tokens: 7 } : { prompt_tokens: 20, completion_tokens: 3 }
    const chunk = { choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: start ? 'tool_calls' : 'stop' }], usage }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const lab = { baseUrl: `http://127.0.0.1:${addr.port}/v1`, api: 'openai-completions', apiKey: 'lab', models: [{ id: 'scout' }] }
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { lab } }))
  const app = await serve(dir, dir, true, false, undefined, new URL('./usage-lock-probe.ts', import.meta.url))
  try {
    const { id: agentId } = await app.request('/agents', { name: '甲', role: '分析', model: 'scout', provider: 'lab' })
    const task = await app.request('/tasks', { goal: '创建并试单' })
    const { id } = await app.request(`/tasks/${task.id}/runs`, { agentId, requestId: crypto.randomUUID() })
    const pending = await poll(async () => (await app.request('/desk')).approvals?.[0])
    assert.equal(pending.tool, 'agent_create')
    await app.request(`/approvals/${pending.id}`, { approved: true })
    const result = await waitRun(app, id, r => r.status === 'succeeded', 6000)
    assert.equal(result.output, '收到')
    const { trial } = JSON.parse(JSON.parse(receipt).content[0].text)
    assert.equal(trial.answer, '拟稿')
    assert.equal((await app.request(`/usage/trial/${trial.trialId}`)).single.interrupted, 1)
    assert.equal((await app.request(`/usage/run/${id}`)).single.interrupted, 1)
  } finally { await app.close() }
  assert.deepEqual(received, ['user', 'trial', 'tool'])
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const attempts = db.prepare('SELECT kind, state, status FROM outbound_attempts ORDER BY rowid').all()
  assert.deepEqual(attempts.map(a => [a.kind, a.state, a.status]), [
    ['run', 'finished', 200], ['trial', 'finished', 200], ['run', 'finished', 200],
  ])
  const samples = db.prepare('SELECT kind, sample FROM usage_samples ORDER BY kind').all()
  assert.deepEqual(samples.map(({ kind, sample }) => {
    const s = JSON.parse(String(sample))
    return [kind, s.finished, s.input, s.output, s.replies]
  }), [['run', true, 40, 6, 2], ['trial', true, 100, 7, 1]])
})
