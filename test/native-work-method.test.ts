import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { parseSkillBlock, SessionManager } from '@earendil-works/pi-coding-agent'
import { registerMethods } from '../src/method-catalog.ts'
import type { Task } from '../src/model.ts'
import { recordWorkInput } from '../src/work-input.ts'
import { calls, launch, prepare, sessionFile, waitRun } from './fixture.ts'

function register(dir: string, version: string) {
  const root = join(dir, 'source')
  mkdirSync(join(root, 'skills/check'), { recursive: true })
  const entry = 'skills/check/SKILL.md'
  writeFileSync(join(root, entry), `---\nname: check\ndescription: 核对\ndisable-model-invocation: true\n---\n核对手册 ${version}`)
  writeFileSync(join(root, 'skills/check/worker.md'), `工作者约定 ${version}`)
  const [{ name, revision }] = registerMethods(dir, [{ kind: 'directory', root, entry, source: 'examples/check', version }])
  return { name, revision }
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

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
    for (const item of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (item.isDirectory()) chmodSync(join(item.parentPath, item.name), 0o700)
    }
    for (const path of [dir, dir + '-samples']) rmSync(path, { recursive: true, force: true })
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
  const resumed = await t.waitFor(async () => {
    const [task]: Task[] = await app.request('/tasks')
    const run = task.runs.find(r => r.resumedFrom === id)
    assert.ok(run)
    return run
  }, { timeout: 12000 })
  const next = await waitRun(app, resumed.id, r => r.status === 'succeeded')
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
