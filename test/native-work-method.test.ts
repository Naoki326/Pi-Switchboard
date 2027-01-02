import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { json } from 'node:stream/consumers'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { parseSkillBlock, SessionManager } from '@earendil-works/pi-coding-agent'
import { type listMethods, registerMethods } from '../src/method-catalog.ts'
import type { MethodSource } from '../src/method-package.ts'
import type { Task } from '../src/model.ts'
import { recordWorkInput } from '../src/work-input.ts'
import { calls, launch, prepare, serve, sessionFile, temporaryRoot, waitRun } from './fixture.ts'
import { simulator } from './provider.ts'

async function resumedRun(app: Awaited<ReturnType<typeof serve>>, id: string, t: TestContext) {
  const resumed = await t.waitFor(async () => {
    const [task]: Task[] = await app.request('/tasks')
    const run = task.runs.find(r => r.resumedFrom === id)
    assert.ok(run)
    return run
  }, { timeout: 12000 })
  return waitRun(app, resumed.id, r => r.status === 'succeeded')
}

function register(dir: string, version: string, requirements?: MethodSource['requirements']) {
  const root = join(dir, 'source')
  mkdirSync(join(root, 'skills/check'), { recursive: true })
  const entry = 'skills/check/SKILL.md'
  writeFileSync(join(root, entry), `---\nname: check\ndescription: 核对\ndisable-model-invocation: true\n---\n核对手册 ${version}`)
  writeFileSync(join(root, 'skills/check/worker.md'), `工作者约定 ${version}`)
  if (requirements) {
    mkdirSync(join(root, 'rules'), { recursive: true })
    writeFileSync(join(root, 'rules/review.md'), `异位约定 ${version}`)
    writeFileSync(join(root, 'rules/check.md'), '核对原件')
    writeFileSync(join(root, 'rules/report.md'), '交回报告')
    writeFileSync(join(root, 'rules/notes.md'), '普通手册')
    writeFileSync(join(root, 'rules/data.txt'), `原始数据 ${version}`)
    writeFileSync(join(root, 'rules/export.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    if (process.platform !== 'win32') writeFileSync(join(root, 'rules/two\nlines.md'), '跨行文件名')
  }
  const [{ name, revision }] = registerMethods(dir, [{ kind: 'directory', root, entry, source: 'examples/check', version, requirements }])
  return { name, revision }
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

function cleanup(dir: string) {
  for (const item of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (item.isDirectory()) chmodSync(join(item.parentPath, item.name), 0o700)
  }
  rmSync(dir, { recursive: true, force: true })
}

async function setup(t: TestContext, beforeReply?: () => Promise<void>) {
  const app = await launch(undefined, {
    preload: new URL('data:text/javascript,process.env.SWITCHBOARD_SLOTS="1"'),
    beforeReply,
  })
  const { dir } = app
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true, timeout: 1500 })
  t.after(async () => {
    db.close()
    await app.close()
    cleanup(dir)
    rmSync(dir + '-samples', { recursive: true, force: true })
  })
  const receipt = (id: string) => db.prepare('SELECT hash FROM run_input_receipts WHERE runId=?').get(id)?.hash
  async function read(enabled: boolean) {
    const { revision } = await app.request('/capabilities')
    await app.request('/capabilities', { revision, section: 'tools', name: 'read', enabled })
  }
  return { app, dir, db, receipt, read, method: register(dir, 'alpha') }
}

test('待执行时换包，明确调用只展开原修订，原生回执仍指向原要求', { timeout: 30000 }, async t => {
  const held = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  t.after(() => release.resolve())
  const { app, dir, receipt, method } = await setup(t, async () => { held.resolve(); await release.promise })
  const { agentId } = await prepare(app)
  await app.request('/tasks', { goal: '私信回执核对' })
  await app.request('/tasks/1/runs', { agentId, requestId: 'hold' })
  await held.promise
  await app.request('/tasks', { goal: '检查工具名单。先不上线。引用 /skill:check' })
  const { id } = await app.request('/tasks/2/runs', { agentId, requestId: 'first', method })
  register(dir, 'beta')
  release.resolve()
  const run = await waitRun(app, id, r => r.status === 'succeeded')
  assert.equal(run.promptDeliveryState, 'received')
  const [plain, { input, messages }] = calls(dir)
  assert.doesNotMatch(JSON.stringify(plain.messages), /本轮只读方法入口|手册缺口|未记录手册要求/)
  const system = messages.find((m: { role: string }) => m.role === 'system').content
  assert.match(system, /未记录手册要求，无法核实运行条件/)
  assert.match(system, /尚未核实/)
  assert.match(system, /不要代替用户验收/)
  assert.doesNotMatch(system, /先给结论|再逐项对照验收要求/)
  const block = parseSkillBlock(input)
  assert.equal(block?.name, 'check', input)
  assert.match(block.content, /核对手册 alpha/)
  assert.doesNotMatch(input, /beta/)
  assert.match(block.userMessage!, /先不上线。引用 \/skill:check/)
  assert.equal(receipt(id), sha(block.userMessage!))
})

test('原生消息匹配但 onInput 原话或调用名不符时不记送达，回收不能换掉已核对的展开', { timeout: 20000 }, async t => {
  const { app, dir, method } = await setup(t)
  const { agentId } = await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单。先不上线' })
  const { id } = await app.request('/tasks/1/runs', { agentId, requestId: 'check', method })
  const run = await waitRun(app, id, r => r.status === 'succeeded')
  const session = run.sessionId!
  const branch = SessionManager.open(sessionFile(dir, session)).getBranch()
  const marker = branch.find(e => e.type === 'custom' && e.customType === 'switchboard.attempt')!
  const index = branch.findIndex(e => e.type === 'message' && e.message.role === 'user')
  const entries = branch.slice(0, index + 1)
  const leafId = entries[index].id
  const text = parseSkillBlock(calls(dir)[0].input)!.userMessage!
  const expected = { text, skill: method.name }
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE runs(id TEXT PRIMARY KEY,sessionId,status,promptDeliveryState,sessionLeaf)')
  db.prepare("INSERT INTO runs VALUES(?,?,'running','unknown',NULL)").run(id, session)
  const accept = (input: typeof expected) => recordWorkInput(db, id, session,
    { markerId: marker.id, hash: sha(text), expected }, { entries, leafId, input })
  assert.throws(() => accept({ ...expected, text: '允许上线' }), /原生输入/)
  assert.throws(() => accept({ ...expected, skill: 'other' }), /原生输入/)
  assert.equal(db.prepare('SELECT promptDeliveryState FROM runs').get()?.promptDeliveryState, 'unknown')
  const matches = accept(expected)
  assert.ok(matches(branch))
  const altered = JSON.parse(JSON.stringify(branch).replace('核对手册 alpha', '核对手册 beta'))
  assert.equal(matches(altered), false)
})

test('已选方法的执行中，纠偏和排队的同名命令都是原文，不改首条回执', { timeout: 20000 }, async t => {
  const held = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  t.after(() => release.resolve())
  const { app, dir, receipt, method } = await setup(t, async () => { held.resolve(); await release.promise })
  const { agentId } = await prepare(app)
  await app.request('/tasks', { goal: '调查等待时间' })
  const { id } = await app.request('/tasks/1/runs', { agentId, requestId: 'manual', method })
  await held.promise
  const original = parseSkillBlock(calls(dir)[0].input)!.userMessage!
  assert.equal(receipt(id), sha(original))
  const steer = '/skill:check 只看首屏'
  const later = '/skill:check 再列证据'
  await app.request(`/live/run/${id}`, { mode: 'followUp', requestId: 'later', text: later })
  await app.request(`/live/run/${id}`, { mode: 'steer', requestId: 'now', text: steer })
  release.resolve()
  await waitRun(app, id, r => r.status === 'succeeded')
  const updates = calls(dir).slice(1).map(c => c.input as string)
  assert.deepEqual(updates.map(text => text.split('\n').at(-1)), [steer, later])
  assert.doesNotMatch(updates.join('\n'), /<skill name=|核对手册/)
  assert.equal(receipt(id), sha(original))
})

test('明确调用送达后模型拒绝，按回执重建时不再展开原方法', { timeout: 20000 }, async t => {
  let reject = true
  const { app, dir, receipt, method } = await setup(t, async () => { if (reject) throw Error('本地回环拒绝') })
  const { agentId } = await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单。不要上线' })
  const { id } = await app.request('/tasks/1/runs', { agentId, requestId: 'manual', method })
  const failed = await waitRun(app, id, r => r.status === 'failed')
  assert.equal(failed.promptDeliveryState, 'received')
  const first = parseSkillBlock(calls(dir)[0].input)!
  assert.equal(receipt(id), sha(first.userMessage!))
  reject = false
  register(dir, 'beta')
  const retry = await app.request(`/runs/${id}/retry`, { requestId: 'retry' })
  const next = await waitRun(app, retry.id, r => r.status === 'succeeded')
  assert.deepEqual(next.method, { ...method, invoke: false })
  const wire = calls(dir)
  assert.equal(wire.length, 2)
  assert.match(wire[1].input, /不要上线/)
  assert.doesNotMatch(wire[1].input, /<skill name=|核对手册/)
  assert.equal(receipt(next.id), sha(wire[1].input))
})

test('显式工作缺本地模型配置时不领写者，补回后同号重试只展开原修订一次', { timeout: 20000 }, async t => {
  const { app, dir, db, receipt, method } = await setup(t)
  const { agentId } = await prepare(app)
  const file = join(dir, 'pi-config', 'models.json')
  const original = readFileSync(file, 'utf8')
  const missing = JSON.parse(original)
  delete missing.providers.lab.apiKey
  writeFileSync(file, JSON.stringify(missing))
  await app.request('/tasks', { goal: '私信回执核对。先不上线，引用 /skill:check' })
  const { id } = await app.request('/tasks/1/runs', { agentId, method, requestId: 'choose' })
  const failed = await waitRun(app, id, r => r.status === 'failed')
  assert.equal(failed.error, '回环模型不可用')
  assert.equal(failed.promptDeliveryState, 'unsent')
  assert.deepEqual((await app.request(`/usage/run/${id}`)).requests, [])
  assert.equal(readFileSync(join(dir, 'requests.jsonl'), 'utf8'), '')
  writeFileSync(file, original)
  register(dir, 'beta')
  const retry = () => app.request(`/runs/${id}/retry`, { requestId: 'repair' })
  const [a, b] = await Promise.all([retry(), retry()])
  assert.equal(a.id, b.id)
  const sent = await waitRun(app, a.id, r => r.status === 'succeeded')
  assert.equal((await retry()).id, sent.id)
  assert.deepEqual(sent.method, { ...method, invoke: false })
  const wire = calls(dir)
  assert.equal(wire.length, 1)
  const block = parseSkillBlock(wire[0].input)
  assert.equal(block?.name, 'check', wire[0].input)
  assert.match(block.content, /核对手册 alpha/)
  assert.match(block.userMessage!, /先不上线，引用 \/skill:check/)
  assert.equal(receipt(sent.id), sha(block.userMessage!))
  assert.equal(failed.sessionId, null)
  assert.equal(db.prepare("SELECT 1 FROM session_handoffs WHERE kind='run' AND owner=?").get(id), undefined)
  assert.equal(receipt(id), undefined)
  const plain = await app.request('/tasks/1/runs', { agentId, requestId: 'plain' })
  assert.equal((await waitRun(app, plain.id, r => r.status === 'succeeded')).method, undefined)
  assert.equal(calls(dir).length, 2)
  assert.doesNotMatch(calls(dir)[1].input, /<skill name=|核对手册/)
})

async function retryClaim(t: TestContext, scenario: 'key' | 'missing' | 'invalid' | 'rollback' | 'entered', legacy = false) {
  const dir = temporaryRoot('method-claim-')
  const lab = await simulator(dir)
  const refused = scenario === 'key' || scenario === 'missing'
  const fault = scenario === 'rollback' ? 'key' : scenario
  const preload = scenario === 'entered' ? undefined : new URL(`./drop-method-config.mjs?fault=${fault}`, import.meta.url)
  let app = await serve(dir, lab.agentDir, true, false, undefined, preload)
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { timeout: 1500 })
  t.after(async () => {
    db.close()
    await app.close()
    await lab.close()
    cleanup(dir)
    rmSync(dir + '-samples', { recursive: true, force: true })
  })
  const method = register(dir, 'alpha')
  const { id: agentId } = await app.request('/agents', { name: '北辰', role: '核对', provider: 'lab', model: 'scout' })
  const file = join(lab.agentDir, 'models.json')
  const original = readFileSync(file)
  if (scenario === 'rollback') db.exec(`CREATE TRIGGER refuse_proof AFTER UPDATE OF methodConfigRefused ON session_handoffs
    WHEN NEW.methodConfigRefused=1 AND (SELECT status FROM runs WHERE id=NEW.owner)='failed'
    BEGIN SELECT RAISE(ABORT, '拒写未启动证明'); END`)
  if (scenario === 'entered') db.exec(`CREATE TRIGGER refuse_pending BEFORE UPDATE OF promptDeliveryState ON runs
    WHEN NEW.requestId='choose' AND NEW.promptDeliveryState='unknown' BEGIN SELECT RAISE(ABORT, '回环模型不可用'); END`)
  await app.request('/tasks', { goal: '先不上线，引用 /skill:check' })
  const { id } = await app.request('/tasks/1/runs', { agentId, method, requestId: 'choose' })
  const failed = await waitRun(app, id, r => r.status === 'failed')
  const error = scenario === 'missing' || scenario === 'invalid' ? 'Pi 执行仅开放本地回环验证，当前模型无法接入' : '回环模型不可用'
  assert.equal(failed.error, scenario === 'rollback' ? '拒写未启动证明' : error)
  assert.equal(failed.promptDeliveryState, 'unsent')
  assert.ok(failed.sessionId)
  const claim = () => db.prepare("SELECT sessionId,file,scope,receipt FROM session_handoffs WHERE kind='run' AND owner=?").get(id)!
  const pending = claim()
  assert.equal(pending.sessionId, failed.sessionId)
  assert.equal(pending.receipt, null)
  const proof = () => db.prepare("SELECT methodConfigRefused FROM session_handoffs WHERE kind='run' AND owner=?").get(id)!.methodConfigRefused
  const initialProof = proof()
  assert.deepEqual((await app.request(`/usage/run/${id}`)).requests, [])
  await app.close()
  // Recreate the old handoff schema, keeping the exact unconfirmed writer and failed run.
  if (legacy) db.exec('ALTER TABLE session_handoffs DROP COLUMN methodConfigRefused')
  const tables = () => db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all()
  const before = tables()
  writeFileSync(file, original)
  register(dir, 'beta')
  app = await serve(dir, lab.agentDir, true)
  assert.deepEqual(tables(), before)
  assert.deepEqual(claim(), pending)
  assert.equal(proof(), legacy ? null : initialProof)
  assert.equal(readFileSync(join(dir, 'requests.jsonl'), 'utf8'), '')
  const retry = () => app.request(`/runs/${id}/retry`, { requestId: 'repair' })
  const [a, b] = await Promise.all([retry(), retry()])
  assert.equal(a.id, b.id)
  const sent = await waitRun(app, a.id, r => r.status === 'succeeded')
  assert.notEqual(sent.sessionId, failed.sessionId)
  assert.deepEqual(sent.method, { ...method, invoke: false })
  assert.deepEqual(claim(), pending)
  const receipt = (run: string) => db.prepare('SELECT hash FROM run_input_receipts WHERE runId=?').get(run)?.hash
  assert.equal(receipt(id), undefined)
  const wire = calls(dir)
  assert.equal(wire.length, 1)
  const input = wire[0].input
  const block = parseSkillBlock(input)
  if (refused && !legacy) {
    assert.equal(block?.name, 'check', input)
    assert.match(block.content, /核对手册 alpha/)
    assert.doesNotMatch(input, /核对手册 beta/)
  } else {
    assert.equal(block, null)
    assert.doesNotMatch(input, /核对手册/)
  }
  const text = block?.userMessage ?? input
  assert.match(text, /先不上线，引用 \/skill:check/)
  assert.equal(receipt(sent.id), sha(text))
  assert.equal(initialProof, refused ? 1 : null)
}

test('领写者后整段模型消失，重试首展原修订一次，不确认旧交接', { timeout: 20000 }, t => retryClaim(t, 'missing'))
test('领写者后模型配置解析失败，重试不展开', { timeout: 20000 }, t => retryClaim(t, 'invalid'))
test('旧库领写者后整段模型消失，升级不补录拒发证明', { timeout: 20000 }, t => retryClaim(t, 'missing', true))
test('领写者后密钥消失，明确拒发的委托重试首展原修订，不确认旧交接', { timeout: 20000 }, t => retryClaim(t, 'key'))
test('拒发证明写入失败，失败收尾和重启不补录，重试不展开', { timeout: 20000 }, t => retryClaim(t, 'rollback'))
test('旧库交接无拒发证明，升级保留占用，不根据失败文案重展', { timeout: 20000 }, t => retryClaim(t, 'key', true))
test('已入箱但零出口、同文案失败，重启重试仍不展开', { timeout: 20000 }, t => retryClaim(t, 'entered'))

test('关闭 read 挡住首投，恢复后同一委托只展开原修订一次，字面命令保留原文', { timeout: 20000 }, async t => {
  const { app, dir, receipt, read, method } = await setup(t)
  const { agentId } = await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单。引用 /skill:check', criteria: '先不上线' })
  const { decision } = await app.request('/tasks/1/requirements', { key: '1:1', decision: 0, text: '不许上线' })
  await read(false)
  const { id } = await app.request('/tasks/1/runs', { agentId, requestId: 'manual', method })
  const failed = await waitRun(app, id, r => r.status === 'failed')
  assert.match(failed.error!, /check.*read/)
  assert.equal(failed.promptDeliveryState, 'unsent')
  assert.equal(failed.sessionId, null)
  assert.deepEqual(failed.requirementReceipts, [])
  assert.deepEqual(failed.method, { ...method, invoke: true })
  assert.deepEqual((await app.request(`/usage/run/${id}`)).requests, [])
  assert.equal(calls(dir).length, 0)
  await read(true)
  register(dir, 'beta')
  const retry = (requestId: string) => app.request(`/runs/${id}/retry`, { requestId })
  const [first, duplicate] = await Promise.all([retry('same'), retry('same')])
  assert.equal(duplicate.id, first.id)
  await assert.rejects(retry('another'), /后续尝试/)
  const next = await waitRun(app, first.id, r => r.status === 'succeeded')
  assert.deepEqual(next.method, { ...method, invoke: false })
  const wire = calls(dir)
  assert.equal(wire.length, 1)
  const block = parseSkillBlock(wire[0].input)
  assert.equal(block?.name, 'check', wire[0].input)
  assert.match(block.content, /核对手册 alpha/)
  assert.match(block.userMessage!, /引用 \/skill:check/)
  assert.match(block.userMessage!, /不许上线/)
  assert.doesNotMatch(block.userMessage!, /<skill name=|核对手册/)
  assert.equal(next.promptDeliveryState, 'received')
  assert.ok(next.requirementReceipts?.some(item => item.key === '1:1' && item.decision === decision))
  const { requests } = await app.request(`/usage/run/${next.id}`)
  // The second HTTP request returns the submit_delivery result, not a second user input.
  assert.deepEqual(requests.map((r: { status: number }) => r.status), [200, 200])
  const branch = SessionManager.open(sessionFile(dir, next.sessionId!)).getBranch()
  assert.equal(branch.filter(e => e.type === 'message' && e.message.role === 'user').length, 1)
  assert.equal(receipt(id), undefined)
  assert.equal(receipt(next.id), sha(block.userMessage!))
})

test('同源满载排队时重启，未入箱的委托重试只展开原修订一次，已出站的委托不重展', { timeout: 30000 }, async t => {
  const dir = temporaryRoot('method-queue-')
  const method = register(dir, 'alpha')
  const inputs: string[] = []
  const disconnected = Promise.withResolvers<void>()
  let token = ''
  const server = createServer(async (req, res) => {
    const { messages } = await json(req) as { messages: { content: string | { text: string }[] }[] }
    const { content } = messages.at(-1)!
    inputs.push(typeof content === 'string' ? content : content.map(p => p.text).join(''))
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': `remote-${inputs.length}` })
    if (inputs.length === 1) {
      token = String(req.headers['x-switchboard-attempt'])
      res.once('close', () => disconnected.resolve())
      return res.write(': running\n\n')
    }
    const choices = [{ index: 0, delta: { role: 'assistant', content: '已核对' }, finish_reason: 'stop' }]
    res.end(`data: ${JSON.stringify({ object: 'chat.completion.chunk', model: 'scout', choices })}\n\ndata: [DONE]\n\n`)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const source = `http://127.0.0.1:${address.port}`
  const cfg = join(dir, 'lab')
  mkdirSync(cfg)
  const lab = { api: 'openai-completions', baseUrl: source + '/v1', apiKey: 'synthetic', models: [{ id: 'scout' }] }
  writeFileSync(join(cfg, 'models.json'), JSON.stringify({ providers: { lab } }))
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const issuer = { source, directory: dir, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) }
  const env = { SWITCHBOARD_SLOTS: '2', SWITCHBOARD_MODEL_LIMIT: '1', SWITCHBOARD_MODEL_RECEIPTS: JSON.stringify([issuer]) }
  const preload = new URL('data:text/javascript,' + encodeURIComponent(`Object.assign(process.env, ${JSON.stringify(env)})`))
  const open = () => serve(dir, cfg, true, false, undefined, preload)
  let app = await open()
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true, timeout: 1500 })
  t.after(async () => { db.close(); await app.close(); cleanup(dir) })
  const { id: agentId } = await app.request('/agents', { name: '核对者', role: '核对', provider: 'lab', model: 'scout' })
  const start = async (goal: string) => {
    const task = await app.request('/tasks', { goal })
    return (await app.request(`/tasks/${task.id}/runs`, { agentId, method, requestId: goal })).id as string
  }
  const ticket = db.prepare(`SELECT attemptId,state,sentAt,status FROM outbound_attempts WHERE kind='run' AND owner=? AND source=?`)
  const first = await start('占满来源')
  await t.waitFor(() => assert.equal(ticket.get(first, source)?.status, 200), { timeout: 8000 })
  const received = db.prepare('SELECT hash FROM run_input_receipts WHERE runId=?')
  assert.equal(received.get(first)?.hash, sha(parseSkillBlock(inputs[0])!.userMessage!))
  const id = await start('核对原件，先不上线。引用 /skill:check')
  const queued = await waitRun(app, id, r => !!r.modelQueued && ticket.get(id, source)?.state === 'waiting', 6000)
  assert.equal(queued.slot?.busy, 1)
  const attemptId = ticket.get(id, source)?.attemptId
  assert.ok(attemptId)
  const unsent = (state: string) => {
    const run = db.prepare(`SELECT promptDeliveryState,sessionId,file,sessionLeaf,revokedAt FROM runs WHERE id=?`).get(id)!
    const handoff = db.prepare("SELECT 1 FROM session_handoffs WHERE kind='run' AND owner=?").get(id)
    const receipt = received.get(id)
    const attempts = ticket.all(id, source).map(r => ({ ...r }))
    t.diagnostic(JSON.stringify({ id, run, handoff: !!handoff, receipt: !!receipt, attempts, http: inputs.length }))
    assert.deepEqual({ ...run }, { promptDeliveryState: 'unsent', sessionId: null, file: null, sessionLeaf: null, revokedAt: null })
    assert.ok(!handoff && !receipt)
    assert.deepEqual(attempts, [{ attemptId, state, sentAt: null, status: null }])
    assert.equal(inputs.length, 1)
    assert.match(inputs[0], /占满来源/)
  }
  unsent('waiting')
  await app.close()
  await disconnected.promise
  unsent('waiting')
  register(dir, 'beta')
  app = await open()
  unsent('cancelled')
  assert.equal(ticket.get(first, source)?.state, 'unknown')
  const payload = JSON.stringify(['switchboard.outbound.v1', source, token, 'remote-1', 'finished'])
  writeFileSync(join(dir, `${token}.sig`), sign(null, Buffer.from(payload), privateKey))
  const retry = (run: string) => app.request(`/runs/${run}/retry`, { requestId: 'again' })
  const next = await retry(id)
  const sent = await waitRun(app, next.id, r => r.status === 'succeeded', 8000)
  assert.equal((await retry(id)).id, next.id)
  assert.deepEqual(sent.method, { ...method, invoke: false })
  assert.equal(ticket.get(first, source)?.state, 'finished')
  assert.equal(inputs.length, 2)
  const block = parseSkillBlock(inputs[1])
  assert.equal(block?.name, 'check', inputs[1])
  assert.match(block.content, /核对手册 alpha/)
  assert.match(block.userMessage!, /先不上线。引用 \/skill:check/)
  assert.equal(received.get(next.id)?.hash, sha(block.userMessage!))
  const branch = SessionManager.open(sessionFile(dir, sent.sessionId!)).getBranch()
  const users = branch.flatMap(e => e.type === 'message' && e.message.role === 'user' ? [e.message.content] : [])
  assert.deepEqual(users, [[{ type: 'text', text: inputs[1] }]])
  assert.equal(ticket.get(id, source)?.state, 'cancelled')
  assert.equal(ticket.get(next.id, source)?.state, 'finished')
  const resumed = await retry(first)
  await waitRun(app, resumed.id, r => r.status === 'succeeded', 8000)
  assert.equal(inputs.length, 3)
  assert.doesNotMatch(inputs[2], /<skill name=|核对手册/)
})

test('已入箱后取消的准入票，即使没有发送时间和输入回执也不能据此重展', { timeout: 20000 }, async t => {
  const held = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const app = await launch(undefined, {
    preload: new URL('data:text/javascript,process.env.SWITCHBOARD_MODEL_LIMIT="1";process.env.SWITCHBOARD_SLOTS="2"'),
    beforeReply: async () => { held.resolve(); await release.promise },
  })
  const { dir } = app
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { timeout: 1500 })
  t.after(async () => {
    release.resolve()
    db.close()
    await app.close()
    cleanup(dir)
    rmSync(dir + '-samples', { recursive: true, force: true })
  })
  const { agentId } = await prepare(app)
  const method = register(dir, 'alpha')
  await app.request('/tasks', { goal: '私信回执核对' })
  await app.request('/tasks/1/runs', { agentId, requestId: 'hold' })
  await held.promise
  await app.request('/tasks', { goal: '检查工具名单。引用 /skill:check' })
  const { id } = await app.request('/tasks/2/runs', { agentId, requestId: 'blocked', method })
  const ticket = db.prepare("SELECT attemptId,state,sentAt,status FROM outbound_attempts WHERE kind='run' AND owner=?")
  await waitRun(app, id, r => !!r.modelQueued && ticket.get(id)?.state === 'waiting')
  const waiting = ticket.get(id)!
  assert.equal(waiting.state, 'waiting')
  db.exec(`CREATE TRIGGER refuse_pending BEFORE UPDATE OF promptDeliveryState ON runs
    WHEN NEW.requestId='blocked' AND NEW.promptDeliveryState='unknown' BEGIN SELECT RAISE(ABORT, '入箱后拒写待发送'); END`)
  release.resolve()
  const failed = await waitRun(app, id, r => r.status === 'failed')
  db.exec('DROP TRIGGER refuse_pending')
  assert.match(failed.error!, /入箱后拒写待发送/)
  assert.equal(failed.promptDeliveryState, 'unsent')
  assert.ok(failed.sessionId)
  assert.ok(db.prepare("SELECT 1 FROM session_handoffs WHERE kind='run' AND owner=?").get(id))
  assert.equal(db.prepare('SELECT 1 FROM run_input_receipts WHERE runId=?').get(id), undefined)
  assert.deepEqual({ ...ticket.get(id) }, { attemptId: waiting.attemptId, state: 'cancelled', sentAt: null, status: null })
  assert.equal(calls(dir).length, 1)
  const next = await app.request(`/runs/${id}/retry`, { requestId: 'retry' })
  await waitRun(app, next.id, r => r.status === 'succeeded')
  const wire = calls(dir)
  assert.equal(wire.length, 2)
  assert.match(wire[1].input, /引用 \/skill:check/)
  assert.doesNotMatch(wire[1].input, /<skill name=|核对手册/)
})

test('两次未发出后异号并发只首投一次；已送达后再遇未发出也不重展', { timeout: 30000 }, async t => {
  let reject = true
  const { app, dir, read, receipt, method } = await setup(t, async () => { if (reject) throw Error('本地回环拒绝') })
  const { agentId } = await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单。保留原件' })
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const body = { agentId, transferId: team.teamChanges[0].id, requestId: 'manual', method }
  const retry = (id: string, requestId: string) => app.request(`/runs/${id}/retry`, { requestId })
  const blocked = async (id: string) => {
    const run = await waitRun(app, id, r => r.status === 'failed')
    assert.match(run.error!, /check.*read/)
    assert.equal(run.promptDeliveryState, 'unsent')
    assert.deepEqual((await app.request(`/usage/run/${id}`)).requests, [])
  }
  await read(false)
  const original = await app.request('/tasks/1/runs', body)
  await blocked(original.id)
  const second = await retry(original.id, 'blocked')
  await blocked(second.id)
  register(dir, 'beta')
  await read(true)
  assert.equal((await app.request('/tasks/1/runs', body)).id, original.id)
  const race = await Promise.allSettled([retry(second.id, 'left'), retry(second.id, 'right')])
  const winners = race.filter(r => r.status === 'fulfilled')
  assert.equal(winners.length, 1)
  assert.match(String(race.find(r => r.status === 'rejected')?.reason), /后续尝试/)
  const sent = await waitRun(app, winners[0].value.id, r => r.status === 'failed')
  assert.equal(sent.promptDeliveryState, 'received')
  assert.deepEqual(sent.method, { ...method, invoke: false })
  const block = parseSkillBlock(calls(dir)[0].input)!
  assert.match(block.content, /核对手册 alpha/)
  assert.equal(receipt(sent.id), sha(block.userMessage!))
  await read(false)
  const fourth = await retry(sent.id, 'blocked-again')
  await blocked(fourth.id)
  reject = false
  await read(true)
  const last = await retry(fourth.id, 'finish')
  await waitRun(app, last.id, r => r.status === 'succeeded')
  const wire = calls(dir)
  assert.equal(wire.length, 2)
  assert.match(wire[1].input, /保留原件/)
  assert.doesNotMatch(wire[1].input, /<skill name=|核对手册/)
  assert.equal(receipt(last.id), sha(wire[1].input))
})

test('首投的原生收据落库失败时，即使没有 HTTP 请求也不能重试未知输入', { timeout: 20000 }, async t => {
  const { app, dir, method } = await setup(t)
  const { agentId } = await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单' })
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { timeout: 1500 })
  try {
    db.exec(`CREATE TRIGGER reject_receipt BEFORE UPDATE OF promptDeliveryState ON runs
      WHEN NEW.promptDeliveryState='received' BEGIN SELECT RAISE(ABORT, '拒绝记录投递'); END`)
    const { id } = await app.request('/tasks/1/runs', { agentId, requestId: 'manual', method })
    const failed = await waitRun(app, id, r => r.status === 'failed')
    assert.equal(failed.promptDeliveryState, 'unknown')
    assert.deepEqual((await app.request(`/usage/run/${id}`)).requests, [])
    db.exec('DROP TRIGGER reject_receipt')
    await assert.rejects(app.request(`/runs/${id}/retry`, { requestId: 'retry' }), /送达状态未知/)
    assert.equal(calls(dir).length, 0)
  } finally { db.close() }
})

test('未发出后转交再转回，原委托不能重试，新巡视不继承选择', { timeout: 20000 }, async t => {
  const { app, dir, read, method } = await setup(t)
  const { agentId } = await prepare(app)
  const other = await app.request('/agents', { name: '新负责人', role: '核对', provider: 'lab', model: 'scout' })
  await app.request('/tasks', { goal: '检查工具名单。引用 /skill:check' })
  const transfer = (revision: number, ownerAgentId: number) => app.request('/tasks/1/team', { revision, ownerAgentId, participantIds: [] })
  const first = await transfer(0, agentId)
  await read(false)
  const { id } = await app.request('/tasks/1/runs', { agentId, transferId: first.teamChanges[0].id, requestId: 'old', method })
  assert.equal((await waitRun(app, id, r => r.status === 'failed')).promptDeliveryState, 'unsent')
  await transfer(1, other.id)
  const current = await transfer(2, agentId)
  await read(true)
  await assert.rejects(app.request(`/runs/${id}/retry`, { requestId: 'retry' }), /责任/)
  const fresh = await app.request('/tasks/1/runs', { agentId, transferId: current.teamChanges.at(-1).id, requestId: 'new', autonomous: true })
  assert.equal((await waitRun(app, fresh.id, r => r.status === 'succeeded')).method, undefined)
  assert.equal(calls(dir).length, 1)
  assert.doesNotMatch(calls(dir)[0].input, /<skill name=|核对手册/)
})

test('独立接手只加本箱工作者约定和入口，保留原限制，回报续原分支不再展开', { timeout: 30000 }, async t => {
  const { app, dir, receipt, method } = await setup(t)
  const { agentId, projectId } = await prepare(app, app.second, 'lead')
  await app.request('/agents', { name: '开发者', role: '协作', provider: 'lab', model: 'scout' })
  await app.request('/tasks', { goal: '开发分工起点', criteria: '先不上线。只引用 /skill:check', projectId })
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const { id } = await app.request('/tasks/1/runs', { agentId, transferId: team.teamChanges[0].id, requestId: 'owner', method })
  const origin = await waitRun(app, id, r => r.status === 'succeeded')
  register(dir, 'beta')
  const next = await resumedRun(app, id, t)
  assert.equal(next.sessionId, origin.sessionId)
  const [task]: Task[] = await app.request('/tasks')
  const [child] = task.reviews
  assert.deepEqual(child.method, { ...method, invoke: false })
  const wire = calls(dir)
  assert.deepEqual(wire.map(c => c.model), ['lead', 'scout', 'lead'])
  const [start, worker, report] = wire.map(c => c.input as string)
  const parent = parseSkillBlock(start)!
  assert.match(parent.content, /核对手册 alpha/)
  const [first, entry, ...rest] = worker.split('\n')
  const match = /^Read (.+) before anything else\.$/.exec(first)
  assert.ok(match && isAbsolute(match[1]) && match[1].endsWith(sep + join('skills', 'check', 'worker.md')), first)
  const workerEntry = join(dirname(match[1]), 'SKILL.md')
  assert.ok(entry.includes(workerEntry))
  assert.notEqual(workerEntry, parent.location)
  const raw = rest.join('\n')
  assert.match(raw, /先不上线。只引用 \/skill:check/)
  assert.ok(raw.includes('接续版本：' + origin.inputTree))
  assert.equal(receipt(child.id), sha(raw))
  assert.equal(receipt(next.id), sha(report))
  assert.doesNotMatch(worker + report, /<skill name=|核对手册/)
  assert.match(report, /按计划继续/)
  assert.doesNotMatch(report, /工作目标：开发分工起点|before anything else/)
})

test('父分支接回后从本轮可见入口重读旧修订，不改历史展开或回报', { timeout: 30000 }, t => checkReturn(t, false))
test('两份手册指定同一异位约定，换版后子执行首读和父分支重读都取原修订', { timeout: 30000 }, t => checkReturn(t, true))

test('父首投、换版后子接手与父恢复只在系统提示看到原修订的手册缺口', { timeout: 30000 }, async t => {
  const { kickoffs, results, history, requests, revision } = await handoff(t, {
    'rules/check.md': { dependencies: { engine: 'v18' }, executables: ['rules/export.sh'] },
    'rules/report.md': { roles: { auditor: 'independent-v2' }, executables: ['missing.sh', 'rules/notes.md'] },
    'rules/notes.md': { files: ['rules/export.sh'] },
  }, 'worker.md')
  assert.equal(requests, 7)
  assert.deepEqual(results.slice(0, 2), ['工作者约定 alpha', '工作者约定 alpha'])
  assert.doesNotMatch(history, /手册缺口|independent-v2|rules\/export\.sh/)
  assert.deepEqual(kickoffs.map(k => k.model), ['lead', 'scout', 'lead'])
  for (const { system, content } of kickoffs) {
    assert.ok(system.includes(revision))
    assert.doesNotMatch(content, /手册缺口|independent-v2|rules\/export\.sh/)
    assert.match(system, /rules\/check\.md.*依赖.*engine.*v18.*未核实/)
    assert.match(system, /rules\/check\.md.*rules\/export\.sh 已封存，当前 Pi 沙盒不能直接运行/)
    assert.match(system, /rules\/report\.md.*角色模型.*auditor.*independent-v2.*未核实/)
    assert.match(system, /rules\/report\.md.*缺少脚本 missing\.sh/)
    assert.match(system, /rules\/report\.md.*脚本 rules\/notes\.md 无执行位/)
    assert.doesNotMatch(system, /未记录手册要求|method-packages|models\.json|实际 不可用/)
  }
})

test('同名方法换版互换受阻手册，旧分支与新委托各按本版提示和实读', { timeout: 30000 }, async t => {
  const check = 'rules/check.md'
  const report = 'rules/report.md'
  const read = { files: ['rules/data.txt'] }
  const needs = (tag: string) => ({ executables: [`${tag}.sh`], dependencies: { engine: tag }, roles: { auditor: tag } })
  const { kickoffs, results, catalogs, revision, child } = await handoff(t,
    { [check]: needs('old'), [report]: read }, '../../rules/data.txt', { [check]: read, [report]: needs('new') })
  const [before, after] = catalogs
  assert.equal(before.revision, revision)
  assert.equal(child.method?.revision, revision)
  assert.equal(after.name, before.name)
  assert.notEqual(after.revision, revision)
  assert.deepEqual(kickoffs.map(k => k.model), ['lead', 'scout', 'lead', 'lead'])
  assert.deepEqual(results.slice(0, 3), ['工作者约定 alpha', '原始数据 alpha', '原始数据 alpha'])
  assert.match(results[3], /本次方法包内的绝对路径/)
  assert.equal(results[4], '原始数据 beta')
  for (const [row, book, other, tag, starts] of [
    [before, check, after, 'old', kickoffs.slice(0, 3)],
    [after, report, before, 'new', kickoffs.slice(3)],
  ] as const) {
    assert.deepEqual(row.handbookGaps, [{ book, reasons: [
      `缺少脚本 ${tag}.sh`, { kind: 'dependencies', name: 'engine', expected: tag }, { kind: 'roles', name: 'auditor', expected: tag },
    ] }])
    const facts = [`缺少脚本 ${tag}.sh`, `需要依赖 engine ${tag}（未核实）`, `需要角色模型 auditor ${tag}（未核实）`]
    for (const { system } of starts) {
      assert.ok(system.includes(row.revision))
      assert.ok(!system.includes(other.revision))
      const lines = system.split('\n').filter(line => line.includes(check) || line.includes(report))
      assert.deepEqual(lines, facts.map(fact => JSON.stringify([book, fact])))
    }
    assert.deepEqual(row.blockers, facts.map(fact => `${book} ${fact}`))
  }
})

async function checkReturn(t: TestContext, declared: boolean) {
  const { results, reads, childEntry, resourceAt, original } = await handoff(t, declared ? {
    'rules/check.md': { worker: 'rules/review.md' },
    'rules/report.md': { worker: 'rules/review.md' },
  } : undefined, declared ? '../../rules/review.md' : 'worker.md')
  const expected = declared ? '异位约定 alpha' : '工作者约定 alpha'
  assert.deepEqual(results.slice(0, 2), [expected, expected])
  assert.ok(childEntry)
  assert.equal(reads[0], resourceAt(childEntry))
  assert.match(results[2], /本次方法包内的绝对路径/)
  assert.equal(new Set([resourceAt(original), ...reads]).size, 3)
}

for (const [problem, worker] of [['缺失', 'rules/missing.md'], ['冲突', 'rules/review.md'], ['路径跨行', 'rules/two\nlines.md']]) {
  test(`约定${problem}只阻断子执行，父分支仍能读取其他手册`, {
    timeout: 30000, skip: process.platform === 'win32' && problem === '路径跨行' && 'NTFS 不允许换行文件名',
  }, async t => {
    const requirements: MethodSource['requirements'] = { 'rules/check.md': { worker }, 'rules/notes.md': {} }
    if (problem === '冲突') requirements['rules/report.md'] = { worker: 'skills/check/worker.md' }
    const { child, results, childEntry } = await handoff(t, requirements, '../../rules/notes.md')
    assert.equal(child.status, 'failed')
    assert.equal(child.promptDeliveryState, 'unsent')
    assert.ok(child.error)
    assert.ok(child.error.includes('rules/check.md') && child.error.includes(worker.replace('\n', '\\n')), child.error)
    if (problem === '冲突') assert.match(child.error, /rules\/report\.md.*skills\/check\/worker\.md/)
    assert.equal(childEntry, undefined)
    assert.equal(results[0], '普通手册')
  })
}

async function handoff(t: TestContext, requirements: MethodSource['requirements'], relativePath: string,
  replacement?: MethodSource['requirements']) {
  const dir = temporaryRoot('method-return-')
  const method = register(dir, 'alpha', requirements)
  const resourceAt = (entry: string) => join(dirname(entry), relativePath)
  const reads: string[] = []
  const results: string[] = []
  const parentInputs: string[] = []
  const kickoffs: { model: string; system: string; content: string }[] = []
  let requests = 0
  let childEntry: string | undefined
  let current = ''
  let original = ''
  const server = createServer(async (req, res) => {
    type Message = { role: string; content: string | { text: string }[] }
    const { model, messages } = await json(req) as { model: string; messages: Message[] }
    requests++
    const { role, content: parts } = messages.at(-1)!
    const system = String(messages.find(m => m.role === 'system')?.content)
    const content = typeof parts === 'string' ? parts : parts.map(p => p.text).join('')
    if (role === 'user') kickoffs.push({ model, system, content })
    const tool = (name: string, args: object) => ({ role: 'assistant', tool_calls: [{
      index: 0, id: crypto.randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) },
    }] })
    function respond() {
      if (role === 'tool') {
        if (reads.length) results.push(content)
        if (replacement && model === 'scout' && results.length === 1 && childEntry) {
          reads.push(resourceAt(childEntry))
          return tool('read', { path: reads.at(-1) })
        }
        if (model === 'lead' && current && results.length === reads.length) return tool('read', { path: resourceAt(original) })
        return { role: 'assistant', content: reads.length ? '已回报读取结果' : '等待核对' }
      }
      if (model === 'lead') {
        parentInputs.push(content)
        const skill = parseSkillBlock(content)
        if (skill && original && replacement) return tool('read', { path: resourceAt(skill.location) })
        if (skill) {
          original = skill.location
          register(dir, 'beta', replacement ?? (requirements ? {} : undefined))
          return tool('dispatch_team', { requests: [{ agentId: 2, question: '核对工作者约定' }], nextStep: '重读约定' })
        }
        current = system
        const entry = current.match(/^本轮只读方法入口（修订 [0-9a-f]+）：(.+)$/m)?.[1] ?? original
        reads.push(resourceAt(entry))
      } else {
        const kickoff = /^Read (.+) before anything else\.\n方法入口：(.+)\n/.exec(content)
        childEntry = kickoff?.[2] ?? ''
        reads.push(kickoff?.[1] ?? '')
      }
      return tool('read', { path: reads.at(-1) })
    }
    const delta = respond()
    const finish_reason = 'tool_calls' in delta ? 'tool_calls' : 'stop'
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n')
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason }] }) + '\n\ndata: [DONE]\n\n')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const cfg = join(dir, 'lab')
  mkdirSync(cfg)
  const lab = { api: 'openai-completions', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'synthetic',
    models: [{ id: 'lead' }, { id: 'scout' }] }
  writeFileSync(join(cfg, 'models.json'), JSON.stringify({ providers: { lab } }))
  const app = await serve(dir, cfg, true, false, undefined, new URL('data:text/javascript,process.env.SWITCHBOARD_SLOTS="1"'))
  t.after(async () => { await app.close(); cleanup(dir) })
  for (const model of ['lead', 'scout']) await app.request('/agents', { name: model, role: '核对', provider: 'lab', model })
  const catalogs: ReturnType<typeof listMethods> = replacement ? await app.request('/methods') : []
  await app.request('/tasks', { goal: '核对工作者约定' })
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: 1, participantIds: [] })
  const { id } = await app.request('/tasks/1/runs', { agentId: 1, transferId: team.teamChanges[0].id, requestId: 'first', method })
  const origin = await waitRun(app, id, r => r.status === 'succeeded')
  const next = await resumedRun(app, id, t)
  assert.equal(next.sessionId, origin.sessionId)
  assert.ok(current.includes(method.revision))
  assert.ok(!current.includes(original))
  assert.doesNotMatch(parentInputs[1], /<skill name=|SKILL\.md/)
  const branch = SessionManager.open(sessionFile(dir, next.sessionId!)).getBranch()
  const users = branch.filter(e => e.type === 'message' && e.message.role === 'user')
  assert.equal(users.length, 2)
  const first = users[0]
  assert.ok(first?.type === 'message' && first.message.role === 'user')
  const content = first.message.content
  const text = typeof content === 'string' ? content : content.find(part => part.type === 'text')?.text
  assert.equal(text && parseSkillBlock(text)?.location, original)
  const [task]: Task[] = await app.request('/tasks')
  if (replacement) {
    const [latest] = await app.request('/methods')
    catalogs.push(latest)
    const { name, revision } = latest
    const { id } = await app.request('/tasks', { goal: '核对新修订' })
    const fresh = await app.request(`/tasks/${id}/runs`, { agentId: 1, requestId: 'fresh', method: { name, revision } })
    await waitRun(app, fresh.id, r => r.status === 'succeeded')
  }
  return { catalogs, child: task.reviews[0], results, reads, childEntry, resourceAt, original,
    kickoffs, requests, history: JSON.stringify(branch), revision: method.revision }
}
