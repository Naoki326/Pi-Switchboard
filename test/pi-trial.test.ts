import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import test from 'node:test'

const agent = { id: 7, name: '编校', role: '核对选段', provider: 'lab', model: 'base' }
const question = '/skill:literal\n试单\u2028引文'
const answer = '这是\u2029拟稿'

function reply(res: ServerResponse) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const content of ['这是', '\u2029拟稿']) {
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content } }] }) + '\n\n')
  }
  res.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
}

test('无项目试单按成员预设发到受管回环，凭据和模型留在宿主', { timeout: 20000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-trial-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE agent_profiles(agentId INTEGER,data TEXT); CREATE TABLE active_agents(id INTEGER); INSERT INTO active_agents VALUES(7)')
  db.prepare('INSERT INTO agent_profiles VALUES(7,?)').run(JSON.stringify({ base: { instructions: '使用原文' }, defaultPresetId: 'edit',
    presets: [{ id: 'edit', name: '校对', model: { provider: 'lab', model: 'selected' }, options: {} }] }))
  const requests: any[] = []
  const server = createServer(async (req, res) => {
    requests.push(await json(req))
    reply(res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const lab = { baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'lab-test-key',
    models: [{ id: 'base' }, { id: 'selected' }] }
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { lab } }))
  const env = process.env
  process.env = { HOME: dir, PI_CODING_AGENT_DIR: dir, SWITCHBOARD_LAB: '1' }
  t.after(() => { process.env = env })
  const { runTrial } = await import('../src/pi-trial.ts')
  const run = () => runTrial(db, dir, agent, question, AbortSignal.timeout(7000))
  if (process.platform !== 'darwin') {
    await assert.rejects(run(), /Pi 隔离不可用/)
    assert.equal(requests.length, 0)
    return
  }
  assert.equal(await run(), answer)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].model, 'selected')
  assert.equal(requests[0].tools?.length ?? 0, 0)
  assert.match(requests[0].messages[0].content, /使用原文/)
  assert.equal(requests[0].messages.at(-1).content, question)
  const attempt = db.prepare('SELECT kind,owner,state FROM outbound_attempts').get()!
  assert.equal(attempt.kind, 'trial')
  assert.match(String(attempt.owner), /^[a-f0-9-]{36}$/)
  assert.equal(attempt.state, 'finished')
})
