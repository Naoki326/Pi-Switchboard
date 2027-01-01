import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import test from 'node:test'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import type { Task } from '../src/model.ts'
import type { Mail } from '../src/mail.ts'
import type { MemberProfile } from '../src/choices.ts'

const path = '/agents/1/profile'
const special = { id: 'special', name: '联调', description: '需要调试设备时使用', model: { provider: 'lab', model: 'lead' },
  options: { instructions: '联调指令', flags: { 'tools:codemode': true, 'tools:write': true, 'skills:verify': true, 'services:device': true, 'extensions:demo.ts': true } } }
const base = { instructions: '基础指令', flags: { 'tools:codemode': false, 'tools:write': false, 'skills:verify': false, 'services:device': false, 'services:pi-switchboard': false, 'extensions:demo.ts': false } }
async function until<T>(read: () => Promise<T | undefined>) {
  const deadline = Date.now() + 30000
  do {
    const value = await read()
    if (value) return value
    await setTimeout(60)
  } while (Date.now() < deadline)
  throw Error('未等到预期状态')
}

test('预设覆盖成员关闭项，基础和其他预设并行互不影响，工作台停用优先', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const { agentId, projectId } = await prepare(app)
  const folder = join(app.dir, 'pi-config', 'extensions')
  mkdirSync(folder)
  writeFileSync(join(folder, 'demo.ts'), `export default pi=>pi.registerTool({name:'demo', label:'demo', description:'测试',parameters:{type:'object',properties:{}},execute:async()=>({content:[],details:{}})})`)
  let caps = await request('/capabilities')
  const configure = async (patch: object) => { caps = await request('/capabilities', { ...patch, revision: caps.revision }) }
  const [extension] = await request('/capabilities/local', { section: 'extensions' })
  await configure({ section: 'extensions', action: 'install', ...extension })
  await configure({ section: 'extensions', action: 'edit', name: 'demo.ts', enabled: true })
  await configure({ section: 'settings', settings: { ...caps.settings, instructions: '公共指令' } })
  await configure({ section: 'skills', action: 'add', enabled: true, markdown: '---\nname: verify\ndescription: 调试\n---\n验证硬件' })
  await configure({ section: 'mcp', action: 'add', enabled: true, name: 'device', connection: { url: 'http://127.0.0.1:1', headers: { Authorization: 'secret-marker' } } })
  const old = await request(path)
  const first = await request(path, { ...old, base, presets: [special, { id: 'quiet', name: '简洁', description: '', options: {} }], defaultPresetId: special.id })
  await assert.rejects(request(path, old), /已变更/)
  await assert.rejects(request(path, { ...first, presets: [special, special] }), /冲突/)
  await assert.rejects(request(path, { ...first, defaultPresetId: 'missing' }), /默认预设/)
  const task = async (presetId?: string) => {
    const { id } = await request('/tasks', { goal: '检查工具名单', projectId, agentId, presetId })
    const run = await request(`/tasks/${id}/runs`, { agentId, requestId: 'start' })
    return waitRun(app, run.id, r => r.status === 'succeeded', 60000)
  }
  await assert.rejects(task('missing'), /预设/)
  assert.equal(calls(app.dir).length, 0)
  const [full, restricted] = await Promise.all([task(), task('base')])
  assert.equal(full.model, 'lead')
  assert.equal(full.presetName, '联调')
  assert.equal(restricted.model, 'scout')
  for (const tool of ['codemode', 'write', 'load_skill', 'mcp_call', 'demo']) {
    assert.ok(full.output.split(',').includes(tool), full.output)
    assert.ok(!restricted.output.split(',').includes(tool), restricted.output)
  }
  const logs = calls(app.dir)
  assert.match(JSON.stringify(logs.find(c => c.model === 'lead')), /公共指令.*联调指令/)
  assert.match(JSON.stringify(logs.find(c => c.model === 'scout')), /公共指令.*基础指令/)
  assert.doesNotMatch(JSON.stringify(await request('/desk')), /secret-marker|联调指令|基础指令/)
  await request(path, { ...first, base: { ...base, flags: { ...base.flags, 'tools:write': true } } })
  const other = await task('quiet')
  assert.match(other.output, /write/)
  assert.doesNotMatch(other.output, /codemode/)
  await configure({ section: 'tools', name: 'write', enabled: false })
  await configure({ section: 'mcp', name: 'device', action: 'edit', enabled: false })
  await configure({ section: 'skills', name: 'verify', action: 'edit', enabled: false })
  await configure({ section: 'extensions', name: 'demo.ts', action: 'edit', enabled: false })
  assert.doesNotMatch((await task('special')).output, /(?:^|,)(write|mcp_call|mcp_list|load_skill|demo)(?:,|$)/)
})

test('同一模型接续按本次预设切换思考强度，模型收到原文和实际级别', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app, app.project, 'reason')
  await app.request(path, { ...await app.request(path), base: { thinking: 'high' },
    presets: [{ id: 'quick', name: '快答', description: '', options: { thinking: 'off' } }] })
  await app.request('/tasks', { goal: '检查工具名单' })
  const run = async (body: object) => {
    const { id } = await app.request('/tasks/1/runs', { agentId, requestId: crypto.randomUUID(), ...body })
    return waitRun(app, id, r => r.status === 'succeeded')
  }
  const first = await run({})
  const next = await run({ presetId: 'quick', sourceRunId: first.id, question: '重新核实' })
  assert.equal(next.sessionId, first.sessionId)
  const requests = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(requests[0].model, 'reason')
  assert.equal(requests[0].reasoning_effort, 'high')
  assert.equal(requests.at(-1).model, 'reason')
  assert.equal(requests.at(-1).reasoning_effort, undefined)
  assert.match(JSON.stringify(requests.at(-1).messages), /检查工具名单.*重新核实/)
  assert.match(next.output, /codemode/)
})

test('换模型续问按所选成果重建，使用本次预设的模型、思考强度、指令和工具', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const profile = await app.request(path)
  await app.request(path, { ...profile, base, presets: [{ ...special, model: { provider: 'lab', model: 'reason' },
    options: { ...special.options, thinking: 'high' } }] })
  await app.request('/tasks', { goal: '检查工具名单' })
  const first = await app.request('/tasks/1/runs', { requestId: 'base', agentId })
  const before = await waitRun(app, first.id, r => r.status === 'succeeded')
  const second = await app.request('/tasks/1/runs', { requestId: 'change', agentId, presetId: special.id,
    sourceRunId: first.id, question: '重新核实' })
  const after = await waitRun(app, second.id, r => r.status === 'succeeded')
  assert.equal(after.sourceRunId, before.id)
  assert.equal(after.sessionMode, 'rebuild')
  assert.ok(before.sessionId && after.sessionId)
  assert.notEqual(after.sessionId, before.sessionId)
  assert.match(after.recovery ?? '', /私有过程无法恢复/)
  assert.doesNotMatch(before.output, /codemode/)
  assert.match(after.output, /codemode/)
  const prompts = calls(app.dir)
  assert.deepEqual(prompts.map(p => p.model), ['scout', 'reason'])
  assert.match(JSON.stringify(prompts[0].messages), /基础指令/)
  const { input, messages } = prompts[1]
  assert.ok(input.includes(before.id))
  assert.ok(input.includes(before.output))
  assert.match(input, /重新核实/)
  assert.doesNotMatch(JSON.stringify(messages), /基础指令/)
  assert.ok(!messages.some((m: { role: string }) => m.role === 'assistant' || m.role === 'tool'))
  const requests = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(requests[0].reasoning_effort, undefined)
  const last = requests.at(-1)
  assert.match(JSON.stringify(last.messages), /联调指令/)
  assert.equal(last.model, 'reason')
  assert.equal(last.reasoning_effort, 'high')
})

test('未唤醒邮件和工作流提问接续保留投递时的预设，重启、更改和删除不回写历史', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const saved = await app.request(path, { ...await app.request(path), base, presets: [special] })
  const send = { requestId: 'queued', agentId, question: '检查工具名单', presetId: special.id }
  const mail = await app.request('/mail', send)
  assert.equal(mail.status, 'queued')
  await assert.rejects(app.request('/mail', { ...send, presetId: 'base' }), /另一封/)
  const entry = { name: '验收', goal: '核对', enabled: true, steps: [{ id: 'one', kind: 'agent', agentId, presetId: 'special', text: '先提问' }] }
  const flow = await app.request('/workflows', entry)
  await app.request('/workflows/1/start', { requestId: 'first', revision: flow.revision })
  const question = await until(async () => ((await app.request('/tasks'))[0] as Task).board.find(e => e.kind === 'question'))
  await app.request(path, { ...saved, base: {}, presets: [] })
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const { request } = next
  assert.deepEqual(await request('/mail', send), mail)
  await request('/mail/1/wake', {})
  const answer = await until(async () => ((await request('/mail')) as Mail[])[0].answer ?? undefined)
  assert.equal(answer, 'codemode,prepare_handoff')
  const { id } = await request('/board/' + question.id + '/answer', { text: '继续', resume: true })
  const run = await waitRun(next, id, r => r.status === 'succeeded')
  assert.equal(run.presetName, '联调')
  assert.equal(run.model, 'lead')
  assert.equal(run.output, '已处理答复')
  for (const c of calls(app.dir)) assert.match(JSON.stringify(c.messages), /联调指令/)
  await assert.rejects(request('/workflows', entry), /预设/)
  await request('/workflows/1/start', { requestId: 'second', revision: flow.revision })
  const failed = await until(async () => (await request('/workflows')).instances.find((i: { status: string }) => i.status === 'failed'))
  assert.match(failed.log.at(-1).message, /预设/)
  assert.equal((await request('/tasks'))[0].runs.length, 0)
})

test('转交不唤醒；负责人按说明选择咨询、复核和分工预设，汇总仍使用自己的配置', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  await prepare(app)
  await request('/agents', { name: '青禾', role: '复核', provider: 'lab', model: 'scout' })
  const owner = { ...special, id: 'host', name: '主持', options: { instructions: '主持指令' } }
  await request(path, { ...await request(path), presets: [owner] })
  await request('/agents/2/profile', { ...await request('/agents/2/profile'), presets: [special], base })
  await request('/tasks', { goal: '验证协作预设' })
  const transfer = { ownerAgentId: 1, revision: 0, participantIds: [] }
  await assert.rejects(request('/tasks/1/team', { ...transfer, presetId: 'special' }), /预设/)
  const result = await request('/tasks/1/team', { ...transfer, presetId: 'host' })
  assert.deepEqual(calls(app.dir), [])
  await request('/tasks/1/runs', { requestId: 'advance', agentId: 1, transferId: result.teamChanges[0].id })
  const task = await until(async () => {
    const [task]: Task[] = await request('/tasks')
    if (task.runs[0]?.output === '预设分工完成') return task
  })
  assert.deepEqual(task.runs.map(r => r.presetId), ['host', 'host'])
  assert.deepEqual(task.reviews.map(r => r.presetId), ['special', 'special'])
  const [privateNote, consultation]: Mail[] = await request('/mail')
  assert.equal(privateNote.presetId, 'base')
  assert.equal(privateNote.answer, '无工具')
  assert.equal(consultation.presetId, 'special')
  assert.equal(consultation.answer, 'codemode')
  assert.match(JSON.stringify(calls(app.dir)[0].messages), /需要调试设备时使用/)
})
