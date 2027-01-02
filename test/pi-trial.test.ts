import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import express from 'express'
import type { UsageReport } from '../src/usage.ts'

const agent = { id: 7, name: '编校', role: '核对选段', provider: 'lab', model: 'base' }
const question = '/skill:literal\n试单\u2028引文'
const answer = '这是\u2029拟稿'

function reply(res: ServerResponse, cached = false) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const details = cached ? { cached_tokens: 60, cache_write_tokens: 5 } : undefined
  for (const [content, output] of [['这是', 3], ['\u2029拟稿', 7]] as const) {
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content } }],
      usage: { prompt_tokens: 100, prompt_tokens_details: details, completion_tokens: output, total_tokens: 100 + output } }) + '\n\n')
  }
  res.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
}

test('无项目试单按成员预设发到受管回环，凭据和模型留在宿主', { timeout: 40000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-trial-'))
  const file = join(dir, 'trial.sqlite')
  const db = new DatabaseSync(file)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  db.exec(`CREATE TABLE tasks(id INTEGER PRIMARY KEY);
    CREATE TABLE agent_profiles(agentId INTEGER PRIMARY KEY,data TEXT);
    CREATE TABLE agents(id INTEGER PRIMARY KEY,name,role,provider,model)`)
  db.prepare('INSERT INTO agents VALUES(:id,:name,:role,:provider,:model)').run(agent)
  db.prepare('INSERT INTO agent_profiles VALUES(7,?)').run(JSON.stringify({ base: { instructions: '使用原文' }, defaultPresetId: 'edit',
    presets: [{ id: 'edit', name: '校对', model: { provider: 'lab', model: 'selected' }, options: {} }] }))
  const routes: string[] = []
  const requests: { model: string; tools?: unknown[]; messages: { content: string }[] }[] = []
  let respond: (res: ServerResponse) => void = reply
  const server = createServer(async (req, res) => {
    requests.push(await json(req) as typeof requests[number])
    routes.push(req.url!)
    respond(res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const lab = { baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'lab-test-key',
    models: [{ id: 'base' }, { id: 'selected', cost: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 } }] }
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { lab } }))
  const env = process.env
  process.env = { HOME: dir, PI_CODING_AGENT_DIR: dir, SWITCHBOARD_LAB: '1', SWITCHBOARD_MODEL_LIMIT: '1' }
  t.after(() => { process.env = env })
  const { controlHost } = await import('../src/control-host.ts')
  const { commands, TrialBlocked } = await import('../src/management.ts')
  const { taskTeam } = await import('../src/team.ts')
  const { mountUsage } = await import('../src/usage.ts')
  const app = express()
  mountUsage(app, db)
  const api = app.listen(0, '127.0.0.1')
  await once(api, 'listening')
  t.after(() => { api.closeAllConnections(); api.close() })
  const bound = api.address()
  assert.ok(bound && typeof bound !== 'string')
  const base = `http://127.0.0.1:${bound.port}`
  async function usage(path: string): Promise<UsageReport> {
    const response = await fetch(base + path)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const data = await response.text()
    assert.doesNotMatch(data, /试单|拟稿|lab-test-key|127\.0\.0\.1|使用原文/)
    return JSON.parse(data)
  }
  const unused = () => assert.fail('试单不操作项目或工作')
  const host = controlHost(db, dir, taskTeam(db), write => write(), { create: unused, repair: unused,
    workInfo: { read: unused, brief: unused, search: unused, detail: unused } }, unused)
  function command(name: string, args: object, signal = AbortSignal.timeout(7000)) {
    return commands.find(c => c.name === name)!.run({ ...host, kind: 'chat', actor: agent.id, signal, taskIds: new Set() }, args)
  }
  const { revision } = await command('agent_get', { agentId: agent.id }) as { revision: string }
  type Receipt = { answer: string; simulation: boolean; trialId: string; usagePath: string }
  const run = (signal?: AbortSignal) => command('agent_trial', { agentId: agent.id, revision, question }, signal) as Promise<Receipt>
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) {
    await assert.rejects(run(), /Pi 隔离不可用/)
    assert.equal(requests.length, 0)
    return
  }
  const first = await run()
  assert.equal(first.answer, answer)
  assert.equal(first.simulation, true)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].model, 'selected')
  assert.equal(requests[0].tools?.length ?? 0, 0)
  assert.match(requests[0].messages[0].content, /使用原文/)
  assert.equal(requests[0].messages.at(-1)?.content, question)
  const attempt = db.prepare('SELECT kind,owner,state FROM outbound_attempts').get()!
  assert.equal(attempt.kind, 'trial')
  assert.match(String(attempt.owner), /^[a-f0-9-]{36}$/)
  assert.equal(attempt.state, 'finished')
  const ledger = () => db.prepare("SELECT owner,state,requestId FROM outbound_attempts WHERE kind='trial' ORDER BY rowid").all()

  await t.test('按本次试单核对累计用量，不并入工作、私聊或会话', async () => {
    const path = `/api/usage/trial/${attempt.owner}`
    const report = await usage(path)
    assert.equal(first.trialId, attempt.owner)
    assert.equal(first.usagePath, path)
    assert.equal(report.requests.length, 1)
    assert.equal(report.requests[0].state, 'finished')
    assert.equal(report.single.total, 107)
    assert.equal(report.single.input, 100)
    assert.equal(report.single.output, 7)
    assert.equal(report.single.cost, 0.001)
    assert.equal(report.single.estimated, true)
    assert.equal(report.single.replies, 1)
    assert.equal(report.single.partial, false)
    assert.equal(report.session, null)
    assert.equal(report.task, null)
    for (const key of [`trial/${crypto.randomUUID()}`, `mail/${first.trialId}`, `run/${first.trialId}`])
      assert.equal((await fetch(`${base}/api/usage/${key}`)).status, 404)
  })

  await t.test('未验证入口具名阻断，建员结果保留且不补发', async () => {
    process.env.SWITCHBOARD_LAB = ''
    try {
      const created = await command('agent_create', { name: '助手', role: '对照', instructions: '查重', trial: question }) as
        { id: number; trialError: string }
      assert.equal(host.teams.member(created.id).name, '助手')
      assert.match(created.trialError, /隔离试单仅开放本地回环/)
      assert.equal(requests.length, 1)
    } finally { process.env.SWITCHBOARD_LAB = '1' }
  })

  await t.test('不绕过工作台网络设置，配置无效时不发请求', async () => {
    writeFileSync(join(dir, 'network.json'), '{')
    try { await assert.rejects(run(), /network.json/) }
    finally { writeFileSync(join(dir, 'network.json'), JSON.stringify({ mode: 'direct' })) }
    assert.equal(requests.length, 1)
  })

  await t.test('试单区分模型缺失和协议未核实，两者都不派发', async () => {
    const file = join(dir, 'models.json')
    try {
      for (const [change, message] of [
        [{ models: [lab.models[0]] }, '目标模型不可用'],
        [{ api: 'openai-responses' }, 'Pi 隔离试单仅开放本地回环验证'],
      ] as const) {
        writeFileSync(file, JSON.stringify({ providers: { lab: { ...lab, ...change } } }))
        await assert.rejects(run(), error => error instanceof TrialBlocked && error.message === message)
      }
    } finally { writeFileSync(file, JSON.stringify({ providers: { lab } })) }
    assert.equal(ledger().length, 1)
    assert.equal(requests.length, 1)
  })

  await t.test('本地凭据缺失不发起请求，不回退其他提供方', async () => {
    writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { lab: { ...lab, apiKey: undefined } } }))
    try { await assert.rejects(run(), /凭据/) }
    finally { writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { lab } })) }
    assert.equal(ledger().length, 1)
    assert.equal(requests.length, 1)
  })

  await t.test('临时工作台只调用指定的本机 Pi 模型，保留提供方路径', async () => {
    const path = join(dir, 'models.json')
    const saved = db.prepare('SELECT data FROM agent_profiles WHERE agentId=7').get()!.data
    const before = requests.length
    const profile = JSON.parse(String(saved))
    profile.presets[0].model.provider = 'local'
    db.prepare('UPDATE agent_profiles SET data=? WHERE agentId=7').run(JSON.stringify(profile))
    writeFileSync(path, JSON.stringify({ providers: { local: { ...lab, baseUrl: `http://127.0.0.1:${address.port}/compat/v1` } } }))
    const { revision } = await command('agent_get', { agentId: agent.id }) as { revision: string }
    const trial = () => command('agent_trial', { agentId: agent.id, revision, question }) as Promise<Receipt>
    try {
      process.env.SWITCHBOARD_LAB_MODEL = 'local/base'
      await assert.rejects(trial(), /仅开放本地回环/)
      process.env.SWITCHBOARD_LAB_MODEL = 'local/selected'
      assert.equal((await trial()).answer, answer)
      assert.equal(requests.length, before + 1)
      assert.equal(requests.at(-1)?.model, 'selected')
      assert.equal(routes.at(-1), '/compat/v1/chat/completions')
    } finally {
      delete process.env.SWITCHBOARD_LAB_MODEL
      db.prepare('UPDATE agent_profiles SET data=? WHERE agentId=7').run(saved)
      writeFileSync(path, JSON.stringify({ providers: { lab } }))
    }
  })

  await t.test('已绑定的试单不把正文转给另一个回环来源', async t => {
    let arrivals = 0
    const other = createServer((_, res) => { ++arrivals; reply(res) })
    other.listen(0, '127.0.0.1')
    await once(other, 'listening')
    t.after(() => { other.closeAllConnections(); other.close() })
    const target = other.address()
    assert.ok(target && typeof target !== 'string')
    respond = res => { res.writeHead(307, { Location: `http://127.0.0.1:${target.port}/v1/chat/completions` }).end() }
    await assert.rejects(run())
    assert.equal(arrivals, 0)
  })

  for (const failure of ['EOF', 'network_error', '无用量 EOF']) await t.test(`${failure} 不返回半截回答，只留已报用量`, async t => {
    const before = requests.length
    // This source stays occupied. Other trials must not rely on a clean EOF releasing it.
    const partial = createServer(async (req, res) => {
      requests.push(await json(req) as typeof requests[number])
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const finish_reason = failure === 'network_error' ? failure : null
      const usage = failure === '无用量 EOF' ? undefined : { prompt_tokens: 50, completion_tokens: 8, total_tokens: 58 }
      const chunk = { choices: [{ index: 0, delta: { content: '半截' }, finish_reason }], usage }
      res.end(`data: ${JSON.stringify(chunk)}\n\n` + (finish_reason ? 'data: [DONE]\n\n' : ''))
    }).listen(0, '127.0.0.1')
    await once(partial, 'listening')
    t.after(() => { partial.closeAllConnections(); partial.close() })
    const target = partial.address()
    assert.ok(target && typeof target !== 'string')
    const baseUrl = `http://127.0.0.1:${target.port}/v1`
    writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { lab: { ...lab, baseUrl } } }))
    let message = ''
    try {
      await assert.rejects(run(), error => {
        assert.ok(error instanceof Error)
        message = error.message
        assert.match(message, /未完成|完整回答/)
        return true
      })
    } finally { writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { lab } })) }
    assert.equal(requests.length, before + 1)
    const current = ledger().at(-1)!
    assert.notEqual(current.owner, attempt.owner)
    assert.equal(current.state, 'unknown')
    const report = await usage(`/api/usage/trial/${current.owner}`)
    assert.equal(report.single.total, failure === '无用量 EOF' ? null : 58)
    assert.equal(report.single.cost, failure === '无用量 EOF' ? null : 0.0005)
    assert.equal(report.single.replies, 0)
    assert.equal(report.requests[0].state, 'unknown')
    assert.ok(message.includes(`/api/usage/trial/${current.owner}`))
    assert.doesNotMatch(message, /半截|lab-test-key|试单\u2028引文/)
  })

  await t.test('建员附带试单被拒时仍可核对这次派发，不复述上游错误', async () => {
    respond = res => res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":{"message":"lab-test-key 私密诊断"}}')
    const created = await command('agent_create', { name: '接待', role: '对照', instructions: '查重', trial: question }) as
      { id: number; trialError: string; trial?: Receipt }
    assert.equal(host.teams.member(created.id).name, '接待')
    assert.equal(created.trial, undefined)
    assert.match(created.trialError, /成员已创建/)
    assert.doesNotMatch(created.trialError, /lab-test-key|私密诊断/)
    const path = `/api/usage/trial/${ledger().at(-1)!.owner}`
    assert.ok(created.trialError.includes(path))
    const report = await usage(path)
    assert.equal(report.requests[0].status, 401)
    assert.equal(report.single.total, null)
    assert.equal(report.single.cost, null)
    assert.equal(report.single.replies, 0)
  })

  await t.test('试单期间重配成员，旧回执不能验证新配置', async () => {
    respond = res => {
      db.prepare('UPDATE agents SET role=? WHERE id=?').run('新职责', agent.id)
      reply(res)
    }
    try { await assert.rejects(run(), /成员配置已变更/) }
    finally { db.prepare('UPDATE agents SET role=? WHERE id=?').run(agent.role, agent.id) }
    assert.equal(ledger().at(-1)?.state, 'finished')
  })

  await t.test('建员附带试单的 HTTP 重试只记一份模型用量，下一次无用量不沿用旧账', async t => {
    const { McpClient } = await import('@earendil-works/pi-mcp')
    const { controlTransport } = await import('../src/control-mcp.ts')
    const client = new McpClient({ name: 'trial', version: '1' })
    t.after(() => client.close())
    await client.connect(await controlTransport({ ...host, kind: 'chat', actor: agent.id, signal: AbortSignal.timeout(7000),
      taskIds: new Set() }, async () => {}))
    const settings = { defaultModel: null, thinking: 'auto', instructions: '', retry: true }
    writeFileSync(join(dir, 'capabilities.json'), JSON.stringify({ settings }))
    t.after(() => rmSync(join(dir, 'capabilities.json')))
    const before = requests.length
    respond = res => {
      if (requests.length === before + 1) res.writeHead(503, { 'Content-Type': 'application/json', 'retry-after-ms': '10' }).end('{}')
      else reply(res, true)
    }
    const { content: [block] } = await client.callTool('agent_create', {
      name: '复查', role: '对照', instructions: '查重', trial: question,
    })
    assert.equal(block.type, 'text')
    const created = JSON.parse(block.text)
    assert.equal(created.trial.answer, answer)
    assert.equal(created.trial.agentId, created.id)
    assert.notEqual(created.trial.trialId, first.trialId)
    assert.equal(created.trial.trialId, ledger().at(-1)!.owner)
    assert.equal(requests.length, before + 2)
    const report = await usage(created.trial.usagePath)
    assert.deepEqual(report.requests.map(r => r.status), [503, 200])
    assert.equal(report.requests[0].requestId, report.requests[1].requestId)
    assert.equal(report.single.total, 107)
    assert.equal(report.single.input, 35)
    assert.equal(report.single.cacheRead, 60)
    assert.equal(report.single.cacheWrite, 5)
    assert.equal(report.single.cost, null)
    assert.equal(report.single.replies, 1)
    assert.equal(report.single.recorded, 1)
    const audit = new DatabaseSync(file, { readOnly: true })
    t.after(() => audit.close())
    const stored = audit.prepare('SELECT kind, sample FROM usage_samples WHERE source=?').all(created.trial.trialId)
    assert.deepEqual(stored.map(r => r.kind), ['trial'])
    assert.doesNotMatch(String(stored[0].sample), /拟稿|引文|lab-test-key|查重/)

    respond = res => res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      .end('data: {"choices":[{"index":0,"delta":{"content":"完成"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    const next = await client.callTool('agent_trial', { agentId: created.id, revision: created.revision, question })
    assert.equal(next.content[0].type, 'text')
    const trial = JSON.parse(next.content[0].text)
    assert.equal(trial.answer, '完成')
    assert.notEqual(trial.trialId, created.trial.trialId)
    const missing = await usage(trial.usagePath)
    assert.equal(missing.single.replies, 1)
    assert.equal(missing.single.total, null)
    assert.equal(missing.single.cost, null)
    assert.equal(missing.single.partial, true)
    assert.deepEqual(await usage(created.trial.usagePath), report)
  })

  await t.test('在途取消断开实际连接，已发送但未确认结束的试单仍占用额度', async () => {
    const before = requests.length
    const stop = new AbortController()
    const seen = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>()
    respond = res => {
      res.once('close', () => closed.resolve())
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const output of [2, 9]) {
        const chunk = { choices: [{ index: 0, delta: { content: '在途' } }],
          usage: { prompt_tokens: 20, completion_tokens: output, total_tokens: 20 + output } }
        res.write(`data: ${JSON.stringify(chunk)}\n\n`)
      }
      seen.resolve()
    }
    const result = run(stop.signal)
    await seen.promise
    const active = ledger().at(-1)!
    assert.equal(active.state, 'sent')
    const path = `/api/usage/trial/${active.owner}`
    let live = await usage(path)
    for (let i = 0; i < 50 && live.single.total !== 29; i++) {
      await wait(20)
      live = await usage(path)
    }
    stop.abort()
    await assert.rejects(result, { name: 'AbortError', message: new RegExp(active.owner as string) })
    assert.equal(live.single.total, 29)
    assert.equal(live.single.running, 1)
    assert.equal(live.single.replies, 0)
    const stopped = await usage(path)
    assert.equal(stopped.single.total, 29)
    assert.equal(stopped.single.running, 0)
    assert.equal(stopped.single.replies, 0)
    assert.equal(stopped.single.partial, true)
    await closed.promise
    assert.equal(ledger().at(-1)?.state, 'unknown')
    assert.equal(requests.length, before + 1)
    assert.equal(ledger().length, requests.length)
    assert.equal(new Set(ledger().map(a => a.owner)).size, new Set(ledger().map(a => a.requestId)).size)

    const waiting = new AbortController()
    const queued = run(waiting.signal)
    for (let i = 0; i < 150 && ledger().at(-1)?.state !== 'waiting'; ++i) await wait(20)
    assert.equal(ledger().at(-1)?.state, 'waiting')
    waiting.abort()
    await assert.rejects(queued, { name: 'AbortError' })
    assert.equal(ledger().at(-1)?.state, 'cancelled')
    const cancelled = await usage(`/api/usage/trial/${ledger().at(-1)!.owner}`)
    assert.equal(cancelled.single.total, null)
    assert.equal(cancelled.single.cost, null)
    assert.equal(cancelled.single.partial, true)
    assert.equal(cancelled.single.replies, 0)
    assert.equal(requests.length, before + 1)
  })
})
