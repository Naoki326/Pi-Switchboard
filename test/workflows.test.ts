import test from 'node:test'
import { existsSync, renameSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { setTimeout } from 'node:timers/promises'
import { launch, prepare, calls, waitRun } from './fixture.ts'

const config = {
  name: '发布核查', enabled: true, goal: '核对变更',
  steps: [
    { id: 'branch', kind: 'branch', field: 'build.result', equals: 'error', yes: '', no: 'end' },
    { id: 'gate', kind: 'confirm', text: '确认核查范围' },
    { id: 'first', kind: 'agent', agentId: 1, text: '整理' },
    { id: 'check', kind: 'branch', field: '', equals: '已整理', yes: '', no: 'end' },
    { id: 'second', kind: 'agent', agentId: 2, text: '复查' },
  ],
}
const input = { build: { result: 'error' } }

test('等待期间原目录换为新资源，工作流不在新根上启动程序', { timeout: 25000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId, agentId } = await prepare(app)
  const flow = await app.request('/workflows', { ...config, steps: [config.steps[1],
    { id: 'build', kind: 'program', agentId, text: 'printf done > result', verify: 'test -s result', timeoutSeconds: 8, retries: 0 }] })
  const { taskId } = await app.request(`/workflows/${flow.id}/start`, { projectId, revision: flow.revision, requestId: 'wait' })
  const gate = await until(app, taskId, 'approval')
  const route = `/projects/${projectId}/resources`
  await app.request(route, { id: 1, revision: 1, remove: true })
  renameSync(app.project, app.project + '-old')
  mkdirSync(app.project)
  await app.request(route, { path: app.project })
  await app.request(`/workflows/tasks/${taskId}`, { action: 'approve', revision: gate.revision })
  await t.waitFor(async () => {
    const item = (await app.request('/workflows')).instances[0]
    assert.notEqual(item.status, 'ready')
  }, { timeout: 4500 })
  const item = (await app.request('/workflows')).instances[0]
  assert.equal(item.status, 'failed')
  assert.match(item.log.at(-1).message, /资源/)
  assert.deepEqual((await app.request('/tasks'))[0].runs, [])
})
type App = Awaited<ReturnType<typeof launch>>
async function until(app: App, id: number, status: string) {
  const limit = Date.now() + 20000
  let item
  do {
    item = (await app.request('/workflows')).instances.find((i: { taskId:number }) => i.taskId === id)
    if (item?.status === status) return item
    await setTimeout(70)
  } while (Date.now() < limit)
  throw Error(JSON.stringify(item))
}

test('工作流快照贯穿重启，手动启动去重，两条分支、人工确认、两人接续与停用', async t => {
  const first = await launch()
  t.after(first.close)
  const { projectId } = await prepare(first)
  await first.request('/agents', { name: '青禾', role: '核对', provider: 'lab', model: 'review' })
  await assert.rejects(first.request('/workflows', { ...config, steps: [...config.steps, { id: 'loop', kind: 'confirm', text: '重复', next: 'gate' }] }), /后续/)
  const definition = await first.request('/workflows', config)
  const path = `/workflows/${definition.id}/start`
  const start = { requestId: 'A', input, revision: definition.revision, projectId: null }
  const { taskId } = await first.request(path, start)
  assert.equal((await first.request(path, start)).taskId, taskId)
  const other = await first.request(path, { ...start, requestId: 'B', input: {} })
  await until(first, other.taskId, 'completed')
  const pending = await until(first, taskId, 'approval')
  await first.request('/tasks/' + taskId + '/project', { projectId })
  assert.deepEqual(calls(first.dir), [])
  const changed = await first.request('/workflows/' + definition.id, { ...definition, name: '已修订', enabled: false, steps: [config.steps[1]] })
  await assert.rejects(first.request(path, { ...start, requestId: 'C', revision: changed.revision }), /停用/)
  await first.close()
  const app = await launch(first.dir)
  t.after(app.close)
  const decision = { action: 'approve', revision: pending.revision }
  const approve = () => app.request(`/workflows/tasks/${taskId}`, decision)
  await approve()
  await assert.rejects(approve(), /刷新/)
  const done = await until(app, taskId, 'completed')
  assert.equal(done.definition.name, '发布核查')
  const task = (await app.request('/tasks')).find((t: {id: number}) => t.id === taskId)
  assert.deepEqual(task.runs.map((r: {executor:string}) => r.executor), ['青禾', '北辰'])
  assert.match(task.runs[0].output, /复查成功/)
  assert.equal(task.acceptedAt, null)
  assert.ok(task.runs.every((r: { cwd: string | null }) => r.cwd === null))
  assert.equal(calls(app.dir).length, 2)
})

test('事件只启动一次工作流，拒绝不唤醒，停用后保留事件工作且不派发', async t => {
  const app = await launch()
  t.after(app.close)
  const flow = await app.request('/workflows', { ...config, steps: config.steps.slice(0, 2) })
  const { key, id } = await app.request('/events', { name: 'CI', goal: '处理 CI', enabled: true, projectId: null,
    workflowId: flow.id, trigger: { kind: 'webhook', field: '', equals: '' } })
  const send = async (delivery: string) => (await fetch(`${app.url}/api/hooks/${id}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Switchboard-Key': key, 'Idempotency-Key': delivery }, body: JSON.stringify(input) })).json()
  const { taskId } = await send('one')
  assert.equal((await send('one')).taskId, taskId)
  const gate = await until(app, taskId, 'approval')
  await app.request(`/workflows/tasks/${taskId}`, { revision: gate.revision, action: 'reject' })
  await until(app, taskId, 'stopped')
  await app.request(`/workflows/${flow.id}`, { ...flow, enabled: false })
  assert.equal((await send('two')).status, 'paused')
  assert.equal((await app.request('/workflows')).instances.length, 1)
  assert.equal((await app.request('/tasks')).length, 2)
  assert.deepEqual(calls(app.dir), [])
})

test('工作流在派发前找不到预设，补回后可重试，不虚构原尝试', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const profile = '/agents/1/profile'
  const original = await app.request(profile)
  const preset = { id: 'organize', name: '整理', description: '', options: {} }
  const saved = await app.request(profile, { ...original, presets: [preset] })
  const flow = await app.request('/workflows', { ...config, steps: [{ ...config.steps[2], presetId: preset.id }] })
  const removed = await app.request(profile, { ...saved, presets: [] })
  const { taskId } = await app.request(`/workflows/${flow.id}/start`, { requestId: 'test', revision: flow.revision })
  const failed = await until(app, taskId, 'failed')
  assert.equal(failed.runId, undefined)
  assert.deepEqual((await app.request('/tasks'))[0].runs, [])
  await app.request(profile, { ...removed, presets: [preset] })
  await app.request(`/workflows/tasks/${taskId}`, { revision: failed.revision, action: 'retry' })
  const done = await until(app, taskId, 'completed')
  const { runs } = (await app.request('/tasks'))[0]
  assert.equal(runs.length, 1)
  assert.equal(runs[0].id, done.previous)
  assert.equal(runs[0].retryOf, null)
})

test('成员失败停在当前步骤，修复后手动重试，不重复之前的交付；临时提问按黑板答复继续', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const agent = { name: '青禾', role: '核对', provider: 'lab', model: 'review' }
  await app.request('/agents', agent)
  const flow = await app.request('/workflows', { ...config, steps: [config.steps[2], config.steps[4], { ...config.steps[2], id: 'ask', text: '先提问' }] })
  await app.request('/agents/2', { ...agent, model: 'missing' })
  const { taskId } = await app.request(`/workflows/${flow.id}/start`, { requestId: 'test', revision: flow.revision, input: {}, projectId: null })
  const failed = await until(app, taskId, 'failed')
  assert.equal(failed.cursor, 1)
  await app.request('/agents/2', agent)
  await app.request(`/workflows/tasks/${taskId}`, { revision: failed.revision, action: 'retry' })
  await until(app, taskId, 'question')
  const [task] = await app.request('/tasks')
  assert.equal(task.runs.filter((r: {output: string}) => r.output === '已整理').length, 1)
  const entry = task.board.find((b: {kind:string}) => b.kind === 'question')
  await app.request(`/board/${entry.id}/answer`, { text: '已核实', resume: true })
  await until(app, taskId, 'completed')
  assert.match((await app.request('/tasks'))[0].runs[0].output, /已处理答复/)
  const resumed = calls(app.dir).at(-1)!
  assert.match(JSON.stringify(resumed.messages), /工作流步骤：先提问/)
  assert.doesNotMatch(resumed.input, /工作流步骤：先提问|上一位成员的交付/)
  assert.match(resumed.input, /已核实/)
})

test('单次定时事件自动启动两位成员，工作流接续项目版本而不修改原目录', async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId } = await prepare(app)
  await app.request('/agents', { name: '青禾', role: '复查文件', provider: 'lab', model: 'review' })
  const flow = await app.request('/workflows', { ...config, steps: [
    { id: 'write', kind: 'agent', agentId: 1, text: '写入验证文件' },
    { id: 'read', kind: 'agent', agentId: 2, text: '读取验证文件' },
  ] })
  await app.request('/events', { name: '定时核查', goal: '检查项目文件', projectId, enabled: true, workflowId: flow.id,
    trigger: { kind: 'timer', start: new Date().toISOString(), every: null } })
  const result = await until(app, 1, 'completed')
  assert.equal(result.origin, '事件 · 定时核查')
  const [task] = await app.request('/tasks')
  assert.equal(task.runs.length, 2)
  assert.match(task.runs[0].output, /pi-workflow-proof/)
  assert.ok(task.runs[0].revision)
  assert.equal(task.runs[0].revision, task.runs[1].revision)
  assert.equal(existsSync(join(app.project, 'verification.txt')), false)
  assert.equal((await app.request('/events')).history[0].taskId, task.id)
})

test('程序与成员混排，模型返回 503 后沿动作回执续作，不重做上步', { timeout: 35000 }, async t => {
  let responses = 0
  const app = await launch(undefined, { async beforeReply() {
    if (++responses === 2) throw new Response('busy', { status: 503 })
  } })
  t.after(app.close)
  const { projectId, agentId } = await prepare(app)
  const flow = await app.request('/workflows', { ...config, goal: '恢复回环目标 混合制作', steps: [
    { id: 'build', kind: 'program', agentId, text: 'printf ready > first', verify: 'test -s first', timeoutSeconds: 8, retries: 1 },
    { id: 'review', kind: 'agent', agentId, text: '核对输入' },
    { id: 'pack', kind: 'program', agentId, text: 'cp first final', verify: 'test "$(cat final)" = ready', timeoutSeconds: 8, retries: 1 },
  ] })
  const { taskId } = await app.request('/workflows/' + flow.id + '/start', { requestId: 'mixed', projectId, revision: flow.revision })
  const end = await until(app, taskId, 'completed')
  const [task] = await app.request('/tasks')
  assert.deepEqual(task.runs.map((r: {status: string}) => r.status), ['succeeded','succeeded','failed','succeeded'])
  assert.equal(task.runs[1].retryOf, task.runs[2].id)
  assert.match(task.runs[2].error, /HTTP 503/)
  assert.equal(task.board.filter((e: {text: string}) => e.text === '已保存第一步').length, 1)
  assert.equal(end.previous, task.runs[0].id)
  assert.match(task.runs[0].output, /核验通过/)
})

test('取消运行中的工作流，重开后仍需手动继续', async t => {
  let hold = true
  const app = await launch(undefined, { beforeReply: async () => { if (hold) await setTimeout(3000) } })
  t.after(app.close)
  const { request } = app
  await prepare(app)
  const flow = await request('/workflows', { ...config, steps: [config.steps[2], config.steps[1]] })
  const { taskId } = await request(`/workflows/${flow.id}/start`, { requestId: 'pause', revision: flow.revision })
  const { runId } = await until(app, taskId, 'running')
  await t.waitFor(() => assert.equal(calls(app.dir).length, 1), { timeout: 5000 })
  const receipt = await request(`/tasks/${taskId}/cancel`, { latestRunId: runId, lastEntryId: null })
  await waitRun(app, runId, r => r.status === 'stopped')
  hold = false
  const paused = (await request('/workflows')).instances[0]
  assert.equal(paused.status, 'paused')
  const resume = () => request(`/workflows/tasks/${taskId}`, { revision: paused.revision, action: 'resume' })
  await assert.rejects(resume(), /已取消/)
  await request(`/tasks/${taskId}/reopen`, receipt)
  assert.deepEqual((await request('/workflows')).instances[0], paused)
  assert.equal(calls(app.dir).length, 1)
  await resume()
  await until(app, taskId, 'approval')
  assert.equal((await request('/tasks'))[0].runs[0].retryOf, runId)
})

test('取消失败的工作流阻止旧页面重试，重新开启后等用户重试原步骤', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const agent = { name: '青禾', role: '核对', provider: 'lab', model: 'scout' }
  const { id } = await request('/agents', agent)
  const flow = await request('/workflows', { ...config, steps: [{ ...config.steps[2], agentId: id }] })
  await request(`/agents/${id}`, { ...agent, model: 'missing' })
  const { taskId } = await request(`/workflows/${flow.id}/start`, { requestId: 'fail', revision: flow.revision })
  const failed = await until(app, taskId, 'failed')
  const task = (await request('/desk')).tasks[0]
  const receipt = await request(`/tasks/${taskId}/cancel`, { latestRunId: task.runs[0].id, lastEntryId: null })
  await request(`/agents/${id}`, agent)
  const retry = () => request(`/workflows/tasks/${taskId}`, { revision: failed.revision, action: 'retry' })
  await assert.rejects(retry(), /已取消/)
  await request(`/tasks/${taskId}/reopen`, receipt)
  assert.deepEqual(await until(app, taskId, 'failed'), failed)
  assert.deepEqual(calls(app.dir), [])
  await retry()
  await until(app, taskId, 'completed')
  assert.equal(calls(app.dir).length, 1)
})
