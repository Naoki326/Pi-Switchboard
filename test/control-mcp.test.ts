import test from 'node:test'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { taskTeam } from '../src/team.ts'
import { bindRun, registration } from './project-resource-fixture.ts'
import { seed, codeId, revision } from './artifact-fixture.ts'
import { releaseStore } from '../src/releases.ts'
import assert from 'node:assert/strict'
import { setTimeout } from 'node:timers/promises'
import { McpClient } from '@earendil-works/pi-mcp'
import { controlTransport } from '../src/control-mcp.ts'
import { launch, prepare, waitRun, calls } from './fixture.ts'

type App = Awaited<ReturnType<typeof launch>>
async function poll(fn: () => Promise<any>) {
  const end = Date.now() + 20000
  while (Date.now() < end) {
    const value = await fn()
    if (value) return value
    await setTimeout(50)
  }
  throw Error('等待工作台响应超时')
}
async function chat(app: App, question: string, options: { confirmTools?: boolean; replyTo?: number } = {}) {
  const letter = await app.request('/mail', { agentId: 1, requestId: crypto.randomUUID(), question, ...options })
  await app.request(`/mail/${letter.id}/wake`, {})
  return { id: letter.id, done: () => poll(async () => (await app.request('/mail')).find((m: {id: number; status: string}) => m.id === letter.id && m.status !== 'running')) }
}

test('内置 MCP 完整握手，能力页只可发现，不能注入主机路径或越过授权', async t => {
  const client = new McpClient({ name: 'test', version: '1' })
  await client.connect(await controlTransport())
  t.after(() => client.close())
  assert.equal(client.serverInfo?.name, 'pi-switchboard')
  const names = (await client.listTools()).map(tool => tool.name)
  for (const name of ['agent_create', 'agent_get', 'agent_trial', 'task_team', 'task_start', 'task_archive', 'workflow_start', 'capability_list']) assert.ok(names.includes(name))
  for (const name of ['request', 'release', 'approvals', 'mail_read']) assert.ok(!names.includes(name))
  await assert.rejects(client.callTool('agent_create', { name: '假成员', role: '测试', instructions: '测试' }))
  await assert.rejects(client.callTool('task_create', { goal: '测试', cwd: '/' }))
})

test('真实工作经内置 MCP 一次确认完成建员、配置回读和无工具模拟接单；拒绝和重复确认不写入', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const { request } = app
  const { id } = await request('/tasks', { goal: '内置管理测试，添加维护员并验证' })
  const run = await request(`/tasks/${id}/runs`, { agentId, requestId: 'control' })
  const pending = await poll(async () => (await request('/desk')).approvals?.[0])
  assert.equal(pending.server, 'pi-switchboard')
  assert.equal(pending.tool, 'agent_create')
  assert.equal(pending.args.trial, '模拟工单：启动异常')
  assert.equal((await request('/desk')).agents.length, 1)
  await request('/approvals/' + pending.id, { approved: true })
  await assert.rejects(request('/approvals/' + pending.id, { approved: true }))
  const result = await waitRun(app, run.id, r => r.status === 'succeeded')
  assert.match(result.output, /模拟回报：请提供复现步骤和版本/)
  assert.match(result.output, /instructionsMatch/)
  assert.equal((await request('/agents/2/profile')).base.instructions, '先核实复现步骤')
  assert.equal((await request('/desk')).agents[1].name, '模拟维护员')
  assert.equal(calls(app.dir).length, 2)
  const observed = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n')
  const recorded = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  try {
    const attempts = recorded.prepare("SELECT kind,owner FROM outbound_attempts WHERE state='finished'").all()
    assert.equal(attempts.length, observed.length)
    assert.equal(attempts.filter(r => r.kind === 'trial' && r.owner !== run.id).length, 1)
  } finally { recorded.close() }
  const other = await chat(app, '内置管理测试，再试一次', { confirmTools: true })
  const approval = await poll(async () => (await request('/desk')).approvals?.[0])
  assert.equal(approval.mailId, other.id)
  assert.equal(approval.topicId, other.id)
  await request('/approvals/' + approval.id, { approved: false })
  assert.match((await other.done()).answer, /拒绝/)
  assert.equal((await request('/desk')).agents.length, 2)
})

test('默认全部允许的私聊追问直接建员并试单，不等待确认，不放行其他话题', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const { request } = app
  const other = await chat(app, '内置管理测试，逐次确认', { confirmTools: true })
  const pending = await poll(async () => (await request('/desk')).approvals?.[0])
  const topic = await chat(app, '先聊聊')
  await topic.done()
  const reply = await chat(app, '内置管理测试，直接创建并试单', { replyTo: topic.id })
  const result = await reply.done()
  assert.match(result.answer, /模拟回报：请提供复现步骤和版本/)
  const desk = await request('/desk')
  assert.equal(desk.agents[1].name, '模拟维护员')
  assert.deepEqual(desk.approvals.map((a: {id: string}) => a.id), [pending.id])
  await request('/approvals/' + pending.id, { approved: false })
  await other.done()
})

test('私聊 MCP 只移动所指工作，支持跨项目和移回独立工作', async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId } = await prepare(app)
  await app.request('/projects', { path: app.second })
  await app.request('/tasks', { projectId, goal: '移动测试' })
  const send = async (msg: string) => (await (await chat(app, '内置管理测试，' + msg)).done()).answer
  assert.match(await send('测试换项目'), /只可操作/)
  assert.match(await send('工作 #1 测试换项目'), /projectId/)
  assert.equal((await app.request('/tasks'))[0].projectId, 2)
  assert.match(await send('工作 #1 测试移出项目'), /projectId/)
  const [task] = await app.request('/tasks')
  assert.equal(task.projectId, null)
  assert.deepEqual(task.runs, [])
})

test('私聊经固定工作台接口处理用户指定工作；不读无关工作，管理开关可停用', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const { request } = app
  await request('/tasks', { goal: '未授权的标题' })
  const denied = await (await chat(app, '内置管理测试，测试越权')).done()
  assert.match(denied.answer, /只可操作/)
  assert.doesNotMatch(denied.answer, /未授权的标题/)
  assert.equal(denied.work, undefined)
  const report = await (await chat(app, '内置管理测试，测试无关报告')).done()
  assert.match(report.answer, /只可读取/)

  const question = '内置管理测试，测试归档工作 #1'
  const before = calls(app.dir).length
  await assert.rejects(request('/mail', { agentId: 1, requestId: crypto.randomUUID(), question, localOnly: true }), /旧版本地查询已停用/)
  assert.equal(calls(app.dir).length, before)
  assert.equal((await request('/tasks'))[0].archivedAt, null)

  // task_get 返回工作卡片。打开卡片不再调用模型，也不归档。
  const lookup = await (await chat(app, '工作 #1 核对现行工作 task_get 1')).done()
  assert.ok(lookup.sessionId)
  assert.deepEqual(lookup.work.ids, [1])
  assert.equal(JSON.parse(JSON.parse(lookup.answer).content[0].text).goal, '未授权的标题')
  const path = `/mail/${lookup.id}/work/1`
  const { task } = await request(path)
  assert.equal(task.id, 1)
  assert.equal(task.archivedAt, null)
  assert.equal(calls(app.dir).length, before + 1)
  assert.equal((await request('/desk')).approvals, undefined)
  assert.equal((await request('/tasks'))[0].archivedAt, null)

  // 默认话题直接执行明确指令，恢复后再核对逐次确认的话题。
  const direct = await (await chat(app, question)).done()
  assert.ok(direct.sessionId)
  assert.deepEqual(JSON.parse(JSON.parse(direct.answer).content[0].text), { archived: true })
  assert.equal((await request('/desk')).approvals, undefined)
  assert.ok((await request('/tasks'))[0].archivedAt)
  const { stamp } = await request(path)
  await request(path, { agentId: lookup.agentId, stamp, command: { action: 'restore' } })
  assert.equal((await request('/tasks'))[0].archivedAt, null)

  const letter = await chat(app, '内置管理测试，分析一下并测试归档工作 #1', { confirmTools: true })
  const approval = await poll(async () => (await request('/desk')).approvals?.[0])
  assert.equal(approval.mailId, letter.id)
  assert.equal(approval.tool, 'task_archive')
  assert.deepEqual(approval.args, { taskId: 1, archived: true })
  assert.equal((await request('/tasks'))[0].archivedAt, null)
  await request('/mail/' + letter.id + '/tools', { confirmTools: false })
  assert.match((await letter.done()).answer, /archived/)
  assert.ok((await request('/tasks'))[0].archivedAt)
  const stopped = await chat(app, '内置管理测试', { confirmTools: true })
  await poll(async () => (await request('/desk')).approvals?.[0])
  await request(`/mail/${stopped.id}/stop`, {})
  assert.equal((await stopped.done()).status, 'stopped')
  assert.equal((await request('/desk')).approvals, undefined)
  const opts = { name: 'pi-switchboard', action: 'edit', enabled: false, section: 'mcp', revision: (await request('/capabilities')).revision }
  await assert.rejects(request('/capabilities', { ...opts, connection: { url: 'http://localhost' } }))
  await request('/capabilities', opts)
  assert.match((await (await chat(app, '内置管理测试')).done()).answer, /未启用/)
})

test('指定交付的版本核对走原报告授权，只返回归属和校验结果，不扩展工作范围', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'origin-report-')))
  const app = await launch(join(root, '.switchboard'))
  t.after(app.close)
  await seed(app)
  const project = await app.request('/projects', { path: app.project })
  const other = await app.request('/projects', { path: app.second })
  await app.request('/tasks/1/project', { projectId: project.id })
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  bindRun(db, codeId, project.id)
  const store = releaseStore(db, project.path)
  const release = String(store.enqueue(1, codeId, revision.tree, 'local'))
  store.update(release, 'switching', '模拟切换')
  const folder = join(root, '.scratch', 'backups', 'release-' + release, '.switchboard')
  mkdirSync(folder, { recursive: true })
  await backup(db, join(folder, 'board.sqlite'))
  store.update(release, 'succeeded', '模拟回执')
  const client = new McpClient({ name: 'test', version: '1' })
  t.after(() => client.close())
  const forbidden = () => { throw Error('不应执行写操作') }
  const taskIds = new Set([2])
  const approvals: unknown[] = []
  await client.connect(await controlTransport({ db, teams: taskTeam(db), kind: 'work', taskId: 2, taskIds,
    actor: 1, signal: new AbortController().signal, transaction: forbidden, post: forbidden, create: forbidden,
    repair: forbidden, trial: forbidden, abilities: forbidden,
    workInfo: { read: forbidden, brief: forbidden, search: forbidden, detail: forbidden } }, async (tool, _, args) => { approvals.push({ tool, args }) }))
  const args = { sourceTaskId: 1, runId: codeId, verifyVersion: true }
  const check = async (sourceTaskId = 1) => {
    const result = await client.callTool('task_report', { ...args, sourceTaskId })
    const [block] = result.content
    assert.equal(block.type, 'text')
    assert.ok(!result.isError, block.text)
    return JSON.parse(block.text)
  }
  const expected = { id: codeId, revision: revision.tree, projectId: project.id, sourceProjectId: project.id,
    access: 'develop', snapshotMatches: true, releaseStatus: 'succeeded' }
  assert.deepEqual(await check(), expected)
  assert.deepEqual(approvals, [{ tool: 'task_report', args }])
  assert.equal(await check(2), null)
  db.prepare('UPDATE project_resources SET path=? WHERE id=?').run(project.path + '-moved', project.id)
  assert.deepEqual(await check(), { ...expected, sourceProjectId: null, releaseOrigin: 'not-workbench' })
  // Exercise the host-only branch in this test process, never in the real workbench.
  const previous = process.cwd()
  try {
    process.chdir(root)
    registration(db, project.id, root)
    assert.deepEqual(await check(), { ...expected, sourceProjectId: null, releaseOrigin: 'verified' })
    db.prepare('UPDATE runs SET cwd=? WHERE id=?').run(join(root, 'other-history'), codeId)
    assert.deepEqual(await check(), { ...expected, sourceProjectId: null, releaseOrigin: 'backup-mismatch',
      releaseMismatches: ['备份与现存记录中的执行目录'] })
    db.prepare('UPDATE runs SET cwd=? WHERE id=?').run(project.path, codeId)
    registration(db, project.id, project.path)
    const again = String(store.enqueue(1, codeId, revision.tree, 'after-move'))
    store.update(again, 'switching', '模拟切换')
    registration(db, project.id, root)
    const second = join(root, '.scratch', 'backups', 'release-' + again, '.switchboard')
    mkdirSync(second, { recursive: true })
    await backup(db, join(second, 'board.sqlite'))
    store.update(again, 'succeeded', '模拟回执')
    assert.deepEqual(await check(), { ...expected, sourceProjectId: null, releaseOrigin: 'verified', releaseRegistration: 'earlier-switch' })
    db.prepare("UPDATE releases SET status='failed' WHERE id=?").run(release)
    assert.deepEqual(await check(), { ...expected, sourceProjectId: null, releaseOrigin: 'backup-mismatch',
      releaseMismatches: ['发布时的项目目录与执行目录'], releaseRegistrationIssue: '前次成功发布与现存记录不符。' })
  } finally { process.chdir(previous) }
  registration(db, project.id, project.path)
  await app.request('/tasks/1/project', { fromProjectId: project.id, projectId: other.id })
  assert.deepEqual(await check(), { ...expected, projectId: other.id })
  db.prepare('DELETE FROM revisions WHERE runId=?').run(codeId)
  assert.deepEqual(await check(), { ...expected, projectId: other.id, snapshotMatches: false })
  assert.deepEqual([...taskIds], [2])
  assert.equal((await client.callTool('task_get', { taskId: 1 })).isError, true)
})
