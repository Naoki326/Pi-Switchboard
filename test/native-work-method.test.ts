import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { json } from 'node:stream/consumers'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { parseSkillBlock, SessionManager } from '@earendil-works/pi-coding-agent'
import { registerMethods } from '../src/method-catalog.ts'
import type { MethodSource } from '../src/method-package.ts'
import type { Task } from '../src/model.ts'
import { recordWorkInput } from '../src/work-input.ts'
import { calls, launch, prepare, serve, sessionFile, temporaryRoot, waitRun } from './fixture.ts'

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
    writeFileSync(join(root, 'rules/two\nlines.md'), '跨行文件名')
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
  return { app, dir, receipt, method: register(dir, 'alpha') }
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
  const [, { input, messages }] = calls(dir)
  const system = messages.find((m: { role: string }) => m.role === 'system').content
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

test('关闭 read 在投递前挡住方法，重试保留修订但不展开字面命令', { timeout: 20000 }, async t => {
  const { app, dir, receipt, method } = await setup(t)
  const { agentId } = await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单。引用 /skill:check' })
  async function read(enabled: boolean) {
    const { revision } = await app.request('/capabilities')
    await app.request('/capabilities', { revision, section: 'tools', name: 'read', enabled })
  }
  await read(false)
  const { id } = await app.request('/tasks/1/runs', { agentId, requestId: 'manual', method })
  const failed = await waitRun(app, id, r => r.status === 'failed')
  assert.match(failed.error!, /check.*read/)
  assert.equal(failed.promptDeliveryState, 'unsent')
  assert.equal(calls(dir).length, 0)
  await read(true)
  register(dir, 'beta')
  const retry = await app.request(`/runs/${id}/retry`, { requestId: 'retry' })
  const next = await waitRun(app, retry.id, r => r.status === 'succeeded')
  assert.deepEqual(next.method, { ...method, invoke: false })
  const wire = calls(dir)
  assert.equal(wire.length, 1)
  assert.match(wire[0].input, /引用 \/skill:check/)
  assert.doesNotMatch(wire[0].input, /<skill name=|核对手册/)
  assert.equal(receipt(next.id), sha(wire[0].input))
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
  const match = /^Read (\/.+\/skills\/check)\/worker\.md before anything else\.$/.exec(first)
  assert.ok(match, first)
  assert.ok(entry.includes(`${match[1]}/SKILL.md`))
  assert.notEqual(`${match[1]}/SKILL.md`, parent.location)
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
  test(`约定${problem}只阻断子执行，父分支仍能读取其他手册`, { timeout: 30000 }, async t => {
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

async function handoff(t: TestContext, requirements: MethodSource['requirements'], relativePath: string) {
  const dir = temporaryRoot('method-return-')
  const method = register(dir, 'alpha', requirements)
  const resourceAt = (entry: string) => join(dirname(entry), relativePath)
  const reads: string[] = []
  const results: string[] = []
  const parentInputs: string[] = []
  let childEntry: string | undefined
  let current = ''
  let original = ''
  const server = createServer(async (req, res) => {
    type Message = { role: string; content: string | { text: string }[] }
    const { model, messages } = await json(req) as { model: string; messages: Message[] }
    const { role, content: parts } = messages.at(-1)!
    const content = typeof parts === 'string' ? parts : parts.map(p => p.text).join('')
    const tool = (name: string, args: object) => ({ role: 'assistant', tool_calls: [{
      index: 0, id: crypto.randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) },
    }] })
    function respond() {
      if (role === 'tool') {
        if (reads.length) results.push(content)
        if (model === 'lead' && current && results.length === reads.length) return tool('read', { path: resourceAt(original) })
        return { role: 'assistant', content: reads.length ? '已回报读取结果' : '等待核对' }
      }
      if (model === 'lead') {
        parentInputs.push(content)
        const skill = parseSkillBlock(content)
        if (skill) {
          original = skill.location
          register(dir, 'beta', requirements ? {} : undefined)
          return tool('dispatch_team', { requests: [{ agentId: 2, question: '核对工作者约定' }], nextStep: '重读约定' })
        }
        current = String(messages.find(m => m.role === 'system')?.content)
        const entry = current.match(/\/[^\n"]+\/skills\/check\/SKILL\.md/)?.[0] ?? original
        reads.push(resourceAt(entry))
      } else {
        const kickoff = /^Read (\/.+) before anything else\.\n方法入口：(\/.+)\n/.exec(content)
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
  assert.ok(JSON.stringify(users[0]).includes(original))
  const [task]: Task[] = await app.request('/tasks')
  return { child: task.reviews[0], results, reads, childEntry, resourceAt, original }
}
