import test, { type TestContext } from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'
import assert from 'node:assert/strict'
import { calls, waitRun } from './fixture.ts'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { environmentBlock, repairRequest } from '../src/environment.ts'
import { projectSelection } from '../src/workbench-project.ts'
import { projectRoot } from '../src/project.ts'
import type { Task, Activity } from '../src/model.ts'
import { deliveries, waiting } from '../web/work.ts'
import { instance, goal, discussion, poll } from './workbench-fixture.ts'
import type { Mail } from '../src/mail.ts'

function action(mail: Mail, action = 'start') {
  return { agentId: mail.agentId, revision: mail.handoff!.revision, action }
}

test('同根登记在两个项目下，即使其中一个还有素材库也不能推断工作归属', async t => {
  const app = await instance()
  t.after(app.close)
  const project = await app.register()
  await app.request(`/projects/${project.id}/resources`, { path: app.second })
  await app.request('/projects', { name: '另一工作室', path: app.project })
  const first = await (await app.send(discussion))()
  const card = await (await app.send('好的', first.id))()
  assert.equal(card.handoff!.brief.projectId, null)
})

test('分支讨论、短认可、模型 null：只给出本实例登记项目，按卡确认且不公开私聊', async t => {
  const app = await instance()
  t.after(app.close)
  const ask = async (q: string, reply?: number) => (await app.send(q, reply))()
  const first = await ask(discussion)
  const second = await ask('说说看', first.id)
  assert.equal((await ask('好的', second.id)).handoff!.brief.projectId, null)
  const project = await app.register()
  for (const q of ['独立工作，不关联项目', '改进工作台验收流程，项目先不要选', '不要改工作台', '只调研工作台验收流程', '改进库存查询项目的工作台验收流程', '修改工作台成员配置', '优化客服工作台验收流程']) {
    const m = await ask(q, second.id)
    assert.equal(m.handoff!.brief.projectId, null, q)
    await app.request(`/mail/${m.id}/handoff`, action(m, 'cancel'))
  }
  const card = await ask('好', second.id)
  assert.equal(card.handoff?.brief.projectId, project.id)
  assert.equal(card.handoff!.project, project.name)
  const prompt = JSON.stringify(calls(app.dir).at(-1)!.messages)
  assert.ok(!prompt.includes(app.project) && !prompt.includes('库存查询'))
  const later = await ask('工作台验收流程优化，先建个档，等通知再开始', second.id)
  assert.equal(later.handoff?.brief.mode, 'record')
  const record = await ask('仅建档，先不要启动', second.id)
  assert.equal(record.handoff?.brief.mode, 'record')
  assert.equal(record.handoff.brief.projectId, project.id)
  await assert.rejects(app.request(`/mail/${record.id}/handoff`, action(record)))
  await app.request(`/mail/${record.id}/handoff`, action(record, 'record'))
  assert.equal((await app.request('/tasks'))[0].runs.length, 0)
  const start = () => app.request(`/mail/${card.id}/handoff`, action(card))
  const [a,b] = await Promise.all([start(), start()])
  assert.equal(a.runId, b.runId)
  const run = await waitRun(app, a.runId, r => r.status !== 'running')
  assert.equal(run.cwd, app.project)
  assert.equal(run.access, 'develop')
  const [task] = await app.request('/tasks')
  assert.equal(task.runs.length, 1)
  assert.ok(!JSON.stringify(task).includes(discussion))
  assert.equal(task.ownerAgentId, 2)
  assert.ok(['failed', 'succeeded'].includes(run.status))
  if (run.status === 'failed') assert.match(run.error!, /bwrap: Creating new namespace failed.*ENOSPC/)
})

test('直接创建先解析再审批；拒绝不建档，全部允许不多问', async t => {
  const app = await instance()
  t.after(app.close)
  const project = await app.register()
  const q = '直接创建工作台验收流程优化工作，仅建档'
  const waiting = await app.send(q, undefined, true, 2)
  const approval = await poll(async () => (await app.request('/desk')).approvals?.[0])
  assert.equal(approval.args.projectId, project.id)
  assert.ok(!JSON.stringify(approval).includes(app.project))
  await app.request('/approvals/' + approval.id, { approved: false })
  await waiting()
  assert.deepEqual(await app.request('/tasks'), [])
  await (await app.send(q))()
  const [task] = await app.request('/tasks')
  assert.equal(task.projectId, project.id)
  assert.deepEqual(task.runs, [])
  for (const constraint of ['项目先不要选', '项目先留空', '只给建议，不写程序']) {
    await (await app.send(`直接创建工作台验收流程改进工作，${constraint}`))()
    assert.equal((await app.request('/tasks'))[0].projectId, null)
  }
})

type Instance = Awaited<ReturnType<typeof instance>>

// The recipient requests MCP tools and echoes their results. Owner runs stay on the workspace lab.
async function repairChat(t: TestContext, app: Instance) {
  const received = new Set<string>()
  const lab = createServer(async (req, res) => {
    if (req.method === 'HEAD') return res.writeHead(204).end()
    const { model, messages } = await json(req) as { model: string; messages: { role: string; content: unknown }[] }
    received.add(model)
    const system = messages.find(m => m.role === 'system')?.content
    if (typeof system !== 'string') return res.writeHead(400).end('缺少系统提示')
    const plan = system.match(/task_repair_environment，核实过的参数：(\{[^}]+\})/)
    const target = system.match(/本分支用户指明的工作编号：(\d+)。/)
    if (!target) return res.writeHead(400).end('没有唯一工作')
    const call = plan ? { tool: 'task_repair_environment', args: JSON.parse(plan[1]) }
      : { tool: 'task_get', args: { taskId: Number(target[1]) } }
    const last = messages.at(-1)!
    const id = crypto.randomUUID()
    const delta = last.role === 'tool' ? { content: last.content } : {
      tool_calls: [{ index: 0, id: 'call_' + id, type: 'function', function: {
        name: 'mcp_call', arguments: JSON.stringify({ server: 'pi-switchboard', ...call }),
      } }],
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const chunk = (delta: object, finish_reason: string | null) => res.write('data: ' + JSON.stringify({
      id: 'chatcmpl-' + id, object: 'chat.completion.chunk', model, created: 1,
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n')
    chunk({ role: 'assistant', ...delta }, null)
    chunk({}, last.role === 'tool' ? 'stop' : 'tool_calls')
    res.end('data: [DONE]\n\n')
  })
  lab.listen(0, '127.0.0.1')
  await once(lab, 'listening')
  t.after(() => lab[Symbol.asyncDispose]())
  const address = lab.address()
  assert.ok(address && typeof address !== 'string')
  const path = join(app.dir, 'pi-config', 'models.json')
  const config = JSON.parse(readFileSync(path, 'utf8'))
  const models = config.providers.lab.models
  const scout = models.find((model: { id: string }) => model.id === 'scout')
  assert.ok(scout)
  models.push({ ...scout, id: 'repair', baseUrl: `http://127.0.0.1:${address.port}/v1` })
  writeFileSync(path, JSON.stringify(config))
  await app.request('/agents/1', { name: '青禾', role: '青禾', provider: 'lab', model: 'repair' })
  return received
}

async function blocked(app: Instance, context = '', note = '保留交接说明', title = goal) {
  const { request } = app
  const { id } = await request('/tasks', { goal: title, context })
  const team = await request(`/tasks/${id}/team`, { ownerAgentId: 2, revision: 0, participantIds: [1], note })
  const transferId = team.teamChanges[0].id
  const run = await request(`/tasks/${id}/runs`, { requestId: 'legacy', agentId: 2, consultantIds: [1], transferId })
  await waitRun(app, run.id, r => r.status === 'succeeded')
  const task: Task = (await request('/tasks'))[0]
  const entry = waiting(task)[0]
  assert.match(entry.text, /仓库路径|项目入口/)
  return { task, entry, transferId }
}

test('未启动的旧独立工作：授权推进时自行核对项目；手改独立的确认卡不可被覆盖', async t => {
  const app = await instance()
  t.after(app.close)
  const { request } = app
  const project = await app.register()
  const { id } = await request('/tasks', { goal })
  const team = await request(`/tasks/${id}/team`, { ownerAgentId: 2, revision: 0, participantIds: [] })
  const run = await request(`/tasks/${id}/runs`, { requestId: 'advance', agentId: 2, consultantIds: [], transferId: team.teamChanges[0].id })
  assert.equal((await waitRun(app, run.id, r => r.status !== 'running')).access, 'develop')
  const card = await (await app.send('请改进工作台验收流程'))()
  assert.equal(card.handoff!.brief.projectId, project.id)
  const path = `/mail/${card.id}/handoff`
  const edited = await request(path, { ...action(card, 'edit'), brief: { ...card.handoff!.brief, projectId: null } })
  const created = await request(path, { ...action(card), revision: edited.revision })
  assert.equal((await waitRun(app, created.runId, r => r.status === 'succeeded')).access, null)
  await (await app.send(`帮工作 #${created.taskId} 修好环境让原负责人继续`))()
  const [manual, auto] = await request('/tasks')
  assert.equal(manual.projectId, null)
  assert.equal(manual.runs.length, 1)
  assert.equal(auto.projectId, project.id)
  assert.equal(auto.runs.length, 1)
  assert.equal(waiting(auto).length, 0)
})

test('任一成员协助旧阻塞：逐次审批可拒绝，并发修复与重启只启动一次，不伪造答复', async t => {
  const app = await instance()
  t.after(app.close)
  const { task, entry, transferId } = await blocked(app)
  const project = await app.register()
  const repairModels = await repairChat(t, app)
  const priorCalls = calls(app.dir).length
  const before = (await app.request('/tasks'))[0]
  const q = `工作 #${task.id} 的项目挂错成独立了，补好让原负责人继续`
  const wrong = await (await app.send(`帮工作 #${task.id} 补关联库存查询项目并继续`))()
  assert.equal(wrong.status, 'succeeded', wrong.error ?? '')
  assert.deepEqual(wrong.work?.ids, [task.id])
  assert.deepEqual((await app.request('/tasks'))[0], before)
  const pending = await app.send(q, undefined, true)
  const approval = await poll(async () => (await app.request('/desk')).approvals?.[0])
  assert.equal(approval.tool, 'task_repair_environment')
  assert.deepEqual(approval.args, { taskId: task.id, projectId: project.id, runId: entry.runId, questionId: entry.id, resume: true })
  await app.request('/approvals/' + approval.id, { approved: false })
  assert.match((await pending()).answer!, /拒绝/)
  assert.deepEqual((await app.request('/tasks'))[0], before)
  const retry = async () => (await app.send(q))()
  const letters = await Promise.all([retry(), retry()])
  assert.ok(letters.some(m => m.answer?.includes('隔离副本')), JSON.stringify(letters))
  const [next]: Task[] = await app.request('/tasks')
  assert.equal(next.projectId, project.id)
  assert.equal(next.runs.length, 2)
  assert.deepEqual(next.teamChanges, task.teamChanges)
  assert.deepEqual(next.runs[1], task.runs[0])
  assert.equal(next.runs[0].transferId, transferId)
  assert.equal(next.runs[0].replyTo, entry.id)
  assert.equal(next.runs[0].access, 'develop')
  assert.equal(next.runs[0].cwd, app.project)
  assert.deepEqual(next.runs[0].consultants, task.runs[0].consultants)
  assert.equal(waiting(next).length, 0)
  assert.equal(next.board[0].answer, null)
  assert.ok(next.board[0].environmentResolvedAt)
  assert.ok(!deliveries(next).some(r => r.id === entry.runId))
  const status = await (await app.send('现在怎么样？', letters[0].id))()
  assert.deepEqual(status.work?.ids, [task.id])
  assert.doesNotMatch(status.answer!, /待答复|独立工作/)
  assert.match(status.answer!, /订单看板/)
  await waitRun(app, next.runs[0].id, r => r.status !== 'running')
  assert.deepEqual([...repairModels], ['repair'])
  const ownerCalls = calls(app.dir).slice(priorCalls)
  assert.deepEqual([...new Set(ownerCalls.map(call => call.model))], ['scout'])
  await app.close()
  const again = await instance(app.dir)
  t.after(again.close)
  await repairChat(t, again)
  const repeated = await (await again.send(q))()
  assert.deepEqual(repeated.work?.ids, [task.id])
  assert.equal((await again.request('/tasks'))[0].runs.length, 2)
})

test('混合阻塞只补项目；明确不恢复不启动', async t => {
  const app = await instance()
  t.after(app.close)
  const mixed = await blocked(app, '混合提问')
  const held = await blocked(app)
  const project = await app.register()
  await repairChat(t, app)
  const ask = async (q: string) => (await app.send(q))()
  await ask(`工作 #${mixed.task.id} 请修好环境继续推进`)
  await ask(`工作 #${held.task.id} 请修复环境，不要恢复旧执行`)
  const [a,b]: Task[] = await app.request('/tasks')
  assert.equal(a.projectId, project.id)
  assert.equal(a.runs.length, 1)
  assert.equal(waiting(a).length, 0)
  assert.equal(b.projectId, project.id)
  assert.equal(b.runs.length, 1)
  assert.match(waiting(b)[0].text, /普通参与者/)
  assert.equal(waiting(b)[0].answer, null)
  assert.equal(waiting(b)[0].remainingQuestion, '是否允许普通参与者重新打开？')
})

test('仅挂项目、仅记录均不启动；答复继续另开开发副本，保留模型预设、授权与历史', async t => {
  const app = await instance()
  t.after(app.close)
  const { request } = app
  const profile = '/agents/2/profile'
  await request(profile, { ...await request(profile), defaultPresetId: 'code', presets: [
    { id: 'code', name: '普通开发', description: '', options: { instructions: '原有预设指令' } },
  ] })
  const { task, entry } = await blocked(app)
  const project = await app.register()
  await request(`/tasks/${task.id}/project`, { projectId: project.id })
  const path = `/board/${entry.id}/answer`
  const text = '入口已确认，继续原开发'
  assert.equal((await request(path, { text, resume: false })).id, null)
  const [idle] = await request('/tasks')
  assert.equal(idle.runs.length, 1)
  assert.equal(idle.board[0].developmentProjectId, project.id)
  const resume = () => request(path, { text, resume: true })
  const [a, b] = await Promise.all([resume(), resume()])
  assert.equal(a.id, b.id)
  const run = await waitRun(app, a.id, r => r.status !== 'running', 90000)
  assert.equal(run.access, 'develop')
  assert.equal(run.presetId, 'code')
  assert.equal(run.cwd, app.project)
  assert.equal(run.replyTo, entry.id)
  assert.deepEqual(run.consultants, task.runs[0].consultants)
  const [after] = await request('/tasks')
  assert.equal(after.runs.length, 2)
  assert.equal(after.board[0].answer, text)
  assert.equal(after.board[0].environmentResolvedAt, null)
  assert.deepEqual(after.runs[1], task.runs[0])
})

test('错误项目、转交后过期审批、已删除的预设、无匹配均拒绝开发且不吞问题', async t => {
  const app = await instance()
  t.after(app.close)
  const { request } = app
  const wrong = await blocked(app)
  const stale = await blocked(app)
  const profile = '/agents/2/profile'
  const base = await request(profile)
  const saved = await request(profile, { ...base, defaultPresetId: 'dev', presets: [{ id: 'dev', name: '开发', description: '', options: {} }] })
  const removed = await blocked(app)
  await request(profile, { ...base, revision: saved.revision })
  const resume = (entry: typeof wrong.entry) => request(`/board/${entry.id}/answer`, { text: '继续开发', resume: true })
  await assert.rejects(resume(wrong.entry), /登记项目/)
  await app.register()
  await request(`/tasks/${wrong.task.id}/project`, { projectId: 1 })
  await assert.rejects(resume(wrong.entry), /登记项目/)
  await assert.rejects(resume(removed.entry), /预设/)
  await repairChat(t, app)
  const mail = await app.send(`请给工作 #${stale.task.id} 修好环境，继续开发`, undefined, true)
  const approval = await poll(async () => (await request('/desk')).approvals?.[0])
  await request(`/tasks/${stale.task.id}/team`, { revision: stale.task.teamChanges.at(-1)!.id, ownerAgentId: null, participantIds: [] })
  await request('/approvals/' + approval.id, { approved: true })
  assert.match((await mail()).answer!, /授权已变化/)
  await assert.rejects(resume(stale.entry), /负责人/)
  const tasks: Task[] = await request('/tasks')
  assert.ok(tasks.every(task => task.runs.length === 1 && !task.board[0].answer && waiting(task).length === 1))
  assert.deepEqual(tasks.map(task => task.projectId), [null, null, 1])
})

for (const mode of ['交办卡', '自助修复', '答复继续']) {
  test(`${mode}：真实隔离工具读取标志、写入、运行测试且交付，原目录字节不变`, async t => {
    const app = await instance()
    t.after(app.close)
    let runId: string, original: string | null = null
    if (mode === '交办卡') {
      await app.register()
      const start = await (await app.send(discussion))()
      const card = await (await app.send('好，就这么办', start.id))()
      assert.equal(card.handoff?.brief.projectId, 2)
      runId = (await app.request(`/mail/${card.id}/handoff`, action(card))).runId
    } else {
      const { entry, task } = await blocked(app)
      original = task.runs[0].sessionId
      await app.register()
      if (mode === '自助修复') {
        await repairChat(t, app)
        const repaired = await (await app.send(`帮我修复工作 #${task.id} 的环境，接着做`))()
        assert.match(repaired.answer!, /隔离副本/)
        runId = (await app.request('/tasks'))[0].runs[0].id
      } else {
        runId = (await app.request(`/board/${entry.id}/answer`, { text: '继续开发', resume: true })).id
      }
    }
    const run = await waitRun(app, runId, r => r.status !== 'running', 90000)
    assert.equal(run.cwd, app.project)
    assert.equal(run.access, 'develop')
    assert.equal(readFileSync(join(app.project, 'marker.txt'), 'utf8'), app.marker)
    assert.equal(readFileSync(join(app.second, 'marker.txt'), 'utf8'), 'unrelated')
    assert.equal(existsSync(join(app.second, 'probe.test.cjs')), false)
    assert.equal(existsSync(join(app.project, 'probe.test.cjs')), false)
    if (run.status === 'failed' && /bwrap: Creating new namespace failed.*ENOSPC/.test(run.error ?? '')) {
      t.skip('嵌套 bwrap 命名空间 ENOSPC，须在支持隔离的宿主复验标志文件及测试')
      return
    }
    assert.equal(run.status, 'succeeded', run.error ?? '')
    assert.ok(run.sessionId && run.sessionId !== original)
    assert.ok(run.revision)
    const report = await app.request(`/runs/${runId}/report`)
    assert.deepEqual(report.changes.files, ['probe.test.cjs'])
    assert.ok(report.changes.patch.includes(app.marker))
    const events: Activity[] = report.events
    assert.deepEqual(events.map(e => e.tool), ['read', 'write', 'bash', 'submit_delivery'])
    assert.ok(events[0].result.includes(app.marker))
    assert.ok(events.every(e => !e.failed))
    assert.equal(events[2].exitCode, 0)
    assert.match(events[2].detail, /node --test/)
    const [after]: Task[] = await app.request('/tasks')
    assert.equal(after.runs.filter(r => r.access === 'develop').length, 1)
    assert.equal(deliveries(after)[0].id, runId)
    assert.equal(waiting(after).length, 0)
  })
}

test('非固定措辞、同名诱饵、含糊认可和无关主题：只选择已登记真实根', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE tasks(id,projectId); CREATE TABLE projects(id,name,path); CREATE VIEW project_resources AS SELECT id projectId,path,0 removed FROM projects;
    INSERT INTO projects VALUES(3,'pi-switchboard','not-here')`)
  const shared = '优化工作台手机端交办卡的布局'
  const resolve = (questions: string[], reply = '') => projectSelection(db, questions, [], reply).resolve(null, shared, '')
  assert.equal(resolve([shared]), null)
  db.prepare('INSERT INTO projects VALUES(47,?,?)').run('自定义名称', projectRoot(process.cwd()))
  assert.equal(resolve(['在项目 #47 做这项改动']), 47)
  assert.equal(resolve(['按你的建议做', '工作台手机端交办卡内容被挡住了']), 47)
  assert.equal(resolve(['好，就这样办', '工作台交办卡太长']), 47)
  assert.equal(resolve(['可以', '工作台怎么安排'], '要先调研，还是立即实施？'), null)
  assert.equal(resolve(['好的', '只讨论工作台的设计']), null)
  assert.equal(resolve(['优化工作台仅出方案']), null)
  assert.equal(resolve(['给订单项目优化工作台交办卡']), null)
  assert.equal(resolve(['工作台新增一个成员']), null)
  assert.equal(resolve(['给我看看工作台支持手机吗']), null)
  assert.equal(resolve(['可以'], '请开发工作台手机端交办卡'), null)
  assert.equal(environmentBlock('请提供仓库入口，同时确认是否允许普通参与者重新打开？'), 'mixed')
  assert.equal(environmentBlock('请确认项目审批范围？'), 'none')
  for (const q of ['#1 的环境修好了吗', '有人说“修好 #1 的环境”', '别帮我修复 #1 的环境', '工作 #1 进度如何']) assert.equal(repairRequest(q), false)
})

test('模拟升级前原交办：从同一话题修复，不用重报工作、项目或问题编号，原卡不变', async t => {
  const app = await instance()
  t.after(app.close)
  const first = await (await app.send(discussion))()
  const card = await (await app.send('好', first.id))()
  const receipt = await app.request(`/mail/${card.id}/handoff`, action(card))
  await waitRun(app, receipt.runId, r => r.status === 'succeeded')
  // Simulate a card created before independent choices were recorded.
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  db.prepare('DELETE FROM independent_choices WHERE taskId=?').run(receipt.taskId)
  db.close()
  const project = await app.register()
  await repairChat(t, app)
  const follow = await (await app.send('帮我修好这项工作的环境，让原负责人接着做。', card.id))()
  assert.match(follow.answer!, /隔离副本/)
  const progress = await (await app.send('现在怎么样？', follow.id))()
  assert.deepEqual(progress.work?.ids, [receipt.taskId])
  assert.match(progress.answer!, /工作 #1 · 推进工作台/)
  assert.ok(progress.answer!.includes(project.name))
  assert.deepEqual((await app.request('/mail') as Mail[]).find(m => m.id === card.id)!.handoff, receipt)
  const tasks: Task[] = await app.request('/tasks')
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].runs.length, 2)
  assert.equal(tasks[0].runs[0].access, 'develop')
  assert.equal(waiting(tasks[0]).length, 0)
  await waitRun(app, tasks[0].runs[0].id, r => r.status !== 'running', 90000)
})

for (const [text, bind] of [['改进工作台验收流程，项目先留空', false], ['直接创建工作台验收流程改进工作，只给建议，不写程序', false], ['没问题，开始做吧', true]] as const) {
  test(`边界：分支指令 ${text}`, () => {
    const db = new DatabaseSync(':memory:')
    try {
      db.exec('CREATE TABLE tasks(id,projectId); CREATE TABLE projects(id,name,path); CREATE VIEW project_resources AS SELECT id projectId,path,0 removed FROM projects')
      db.prepare('INSERT INTO projects VALUES(17,?,?)').run('自定义名称', projectRoot(process.cwd()))
      assert.equal(projectSelection(db, [text, discussion], [], '可以改进工作台验收流程').resolve(null, goal, ''), bind ? 17 : null)
    } finally { db.close() }
  })
}

test('边界：不能把业务问题当成环境确认', () => {
  assert.equal(environmentBlock('请提供项目入口并确定默认保留天数？'), 'mixed')
})

test('边界：只计划明天修复不是执行命令', () => {
  assert.equal(repairRequest('工作 #2 我打算明天修复环境，今天什么也别做。'), false)
})

test('边界：修复但先别让原负责人继续', async t => {
  const app = await instance()
  t.after(app.close)
  const { task } = await blocked(app)
  const project = await app.register()
  await repairChat(t, app)
  await (await app.send(`请修好工作 #${task.id} 的环境，先别让原负责人继续。`))()
  const [after] = await app.request('/tasks')
  assert.equal(after.projectId, project.id)
  assert.equal(after.runs.length, 1)
})

test('边界：当前完整标题优先于上一轮编号，后续进度保持同一工作', async t => {
  const app = await instance()
  t.after(app.close)
  const first = await blocked(app)
  const title = '推进工作台验收流程改进：允许继续补充反馈'
  const second = await blocked(app, '', '按原目标开发', title)
  const project = await app.register()
  await repairChat(t, app)
  const previous = await (await app.send(`工作 #${first.task.id} 进度如何？`))()
  assert.deepEqual(previous.work?.ids, [first.task.id])
  const result = await (await app.send(`请帮我修复《${title}》的环境，让原负责人继续`, previous.id))()
  const [b,a] = await app.request('/tasks')
  assert.equal(a.projectId, null)
  assert.equal(b.projectId, project.id)
  assert.equal(b.runs.length, 2)
  const progress = await (await app.send('现在怎么样？', result.id))()
  assert.deepEqual(progress.work?.ids, [second.task.id])
  assert.ok(progress.answer?.includes(`工作 #${second.task.id} · ${title}`))
})

test('边界：交接指定其他项目，不得补成自身项目', async t => {
  const app = await instance()
  t.after(app.close)
  const { task } = await blocked(app, '', '只改库存查询项目')
  await app.register()
  await (await app.send(`请修好工作 #${task.id} 的环境，继续开发`))()
  const [after] = await app.request('/tasks')
  assert.equal(after.projectId, null)
  assert.equal(after.runs.length, 1)
})

test('边界：升级前原分支明确独立，历史只用于阻止扩权', async t => {
  const app = await instance()
  t.after(app.close)
  const first = await (await app.send('改进工作台验收流程，明确作为独立工作，不关联项目'))()
  const card = await (await app.send('好，就这么办', first.id))()
  const receipt = await app.request(`/mail/${card.id}/handoff`, action(card))
  await waitRun(app, receipt.runId, r => r.status === 'succeeded')
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  db.prepare('DELETE FROM independent_choices WHERE taskId=?').run(receipt.taskId)
  db.close()
  await app.register()
  const [before] = await app.request('/tasks')
  const { id } = await app.request(`/board/${waiting(before)[0].id}/answer`, { text: '沿用原约定，接着做', resume: true })
  assert.equal((await waitRun(app, id, r => r.status !== 'running')).access, null)
  assert.equal((await app.request('/tasks'))[0].projectId, null)
})

test('部分解除只保留业务决定，范围过期拒绝；仅记录与明确不恢复不启动', async t => {
  const app = await instance()
  t.after(app.close)
  const { task, entry } = await blocked(app, '一句混合')
  const project = await app.register()
  const path = `/board/${entry.id}/answer`
  await assert.rejects(app.request(path, { text: '继续', resume: true, developmentProjectId: null }), /开发项目已变化/)
  await repairChat(t, app)
  await (await app.send(`请帮工作 #${task.id} 修复环境，继续推进`))()
  const [next] = await app.request('/tasks')
  assert.equal(next.projectId, project.id)
  assert.equal(next.runs.length, 1)
  assert.equal(waiting(next)[0].remainingQuestion, '确定默认保留天数？')
  assert.equal(waiting(next)[0].answer, null)
  const answer = { text: '保留七天，不要让原负责人继续', resume: true, developmentProjectId: project.id }
  assert.equal((await app.request(path, answer)).id, null)
  assert.equal((await app.request('/tasks'))[0].runs.length, 1)
})

test('内置 MCP 推进与前端同样按审批锁定真实项目，登记变化不可扩大范围', async t => {
  const app = await instance()
  t.after(app.close)
  const { request } = app
  const { id } = await request('/tasks', { goal })
  await request(`/tasks/${id}/team`, { revision: 0, ownerAgentId: 2, participantIds: [] })
  const start = () => app.send(`工作 #${id} 工作台验收流程按交接推进`, undefined, true)
  const preview = () => poll(async () => (await request('/desk')).approvals?.[0])
  const stale = await start()
  const initial = await preview()
  assert.equal(initial.tool, 'task_start')
  assert.equal(initial.args.projectId, null)
  const project = await app.register()
  await request('/approvals/' + initial.id, { approved: true })
  await stale()
  const [before] = await request('/tasks')
  assert.equal(before.projectId, null)
  assert.equal(before.runs.length, 0)
  await (await app.send(`工作 #${id} 工作台验收流程下周按交接推进，今天先别开始开发`))()
  assert.equal((await request('/tasks'))[0].runs.length, 0)
  const submit = await start()
  const approval = await preview()
  assert.equal(approval.args.projectId, project.id)
  assert.ok(!JSON.stringify(approval).includes(app.project))
  await request('/approvals/' + approval.id, { approved: true })
  await submit()
  const [after] = await request('/tasks')
  assert.equal(after.projectId, project.id)
  assert.equal(after.runs.length, 1)
  assert.equal(after.runs[0].access, 'develop')
  await waitRun(app, after.runs[0].id, r => r.status !== 'running', 90000)
})

test('完整标题不匹配时不回退到短标题或上一轮编号', async t => {
  const app = await instance()
  t.after(app.close)
  const title = '推进工作台验收流程改进：开发归档'
  const { task } = await blocked(app, '', '', title)
  await app.register()
  const prior = await (await app.send(`工作 #${task.id} 现在怎么样？`))()
  for (const target of [`《${title}列表》`, `${title}列表`]) {
    await (await app.send(`请帮我修好${target}的环境，让原负责人继续。`, prior.id))()
    const [after] = await app.request('/tasks')
    assert.equal(after.projectId, null)
    assert.equal(after.runs.length, 1)
  }
})

test('环境修复遵守开发和模型暂缓指令，业务地址不是仓库入口', async t => {
  const app = await instance()
  t.after(app.close)
  const a = await blocked(app), b = await blocked(app), c = await blocked(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  db.prepare('UPDATE board SET text=? WHERE id=?').run('请提供项目入口和反馈表单的跳转地址？', c.entry.id)
  db.close()
  const project = await app.register()
  await repairChat(t, app)
  for (const [id, what] of [[a.task.id, '先不要开始开发'], [b.task.id, '不要调用模型'], [c.task.id, '接着做']]) {
    await (await app.send(`请帮我修好工作 #${id} 的环境，${what}。`))()
  }
  const tasks: Task[] = await app.request('/tasks')
  assert.deepEqual(tasks.map(t => t.runs.length), [1,1,1])
  assert.ok(tasks.every(t => t.projectId === project.id))
  assert.match(waiting(tasks[0])[0].remainingQuestion!, /反馈表单的跳转地址/)
  assert.deepEqual(tasks.map(t => waiting(t).length), [1,0,0])
})
