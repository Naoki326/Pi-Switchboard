import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { renameSync, writeFileSync, readFileSync } from 'node:fs'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import type { Mail } from '../src/mail.ts'
import type { Task } from '../src/model.ts'
import { handoffCommand } from '../src/handoff-command.ts'
import { workReference } from '../src/mail-work.ts'

type App = Awaited<ReturnType<typeof launch>>
async function ask(app: App, agentId: number, question: string, replyTo?: number) {
  const { id } = await app.request('/mail', { requestId: crypto.randomUUID(), agentId, question, replyTo })
  await app.request(`/mail/${id}/wake`, {})
  for (let i = 0; i < 300; i++) {
    const mail = (await app.request('/mail') as Mail[]).find(m => m.id === id)!
    if (mail.status === 'succeeded') return mail
    assert.equal(mail.status, 'running', mail.error ?? '')
    await delay(50)
  }
  throw Error('没有收到回信')
}
async function progress(app: App, agentId: number, replyTo: number, question: string, taskId: number) {
  const turn = await ask(app, agentId, question, replyTo)
  assert.ok(turn.sessionId)
  // 工具参数不带 #，只能沿用原交办或本分支用户指明的工作。
  const reply = await ask(app, agentId, `核对现行工作 task_get ${taskId}`, turn.id)
  assert.ok(reply.sessionId)
  assert.deepEqual(reply.work?.ids, [taskId], reply.answer ?? '')
  return { id: reply.id, task: JSON.parse(JSON.parse(reply.answer!).content[0].text) }
}
function action(mail: Mail, action = 'start') {
  return { agentId: mail.agentId, revision: mail.handoff!.revision, action }
}
const path = (m: Mail) => `/mail/${m.id}/handoff`
const colleague = { name: '青禾', role: '研究', provider: 'lab', model: 'scout' }

test('多轮讨论后交给另一位成员：一句确认与点击竞争，真实待答复、继续交付，重启不重复', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  await app.request('/agents', colleague)
  const first = await ask(app, agentId, '比较离线方案，先聊聊')
  assert.equal(first.handoff, undefined)
  const card = await ask(app, agentId, '交给青禾负责', first.id)
  assert.equal(card.handoff?.owner, '青禾', card.answer ?? '')
  assert.deepEqual(await app.request('/tasks'), [])
  const send = { requestId: 'confirm', agentId, replyTo: card.id, handoffRevision: card.handoff!.revision, question: '确认交办。' }
  const [receipt, retry, click] = await Promise.all([app.request('/mail', send), app.request('/mail', send), app.request(path(card), action(card))])
  assert.equal(receipt.id, retry.id)
  assert.equal(receipt.sessionId, null)
  assert.match(receipt.answer, /工作 #1.*青禾/)
  await waitRun(app, click.runId, r => r.status === 'succeeded')
  const list: Task[] = await app.request('/tasks')
  assert.equal(list.length, 1)
  const [task] = list
  assert.equal(task.ownerAgentId, 2)
  assert.equal(task.runs.length, 1)
  assert.equal(task.runs[0].autonomous, true)
  assert.equal(task.runs[0].transferId, task.teamChanges[0].id)
  assert.equal(task.runs[0].cwd, null)
  assert.equal(task.acceptedAt, null)
  assert.doesNotMatch(calls(app.dir).at(-1)!.input, /先聊聊|交给青禾负责/)
  assert.equal(calls(app.dir).length, 3)
  const waiting = await progress(app, agentId, receipt.id, '现在怎么样？', 1)
  assert.match(waiting.task.summary, /工作 #1.*比较离线方案[\s\S]*待答复/)
  const question = task.board.find(b => b.kind === 'question')!
  assert.deepEqual(waiting.task.questions, [{ id: question.id, runId: click.runId }])
  assert.deepEqual(waiting.task.deliveryIds, [])
  assert.doesNotMatch(JSON.stringify(waiting.task), /先聊聊|交给青禾负责/)
  const continuation = await app.request(`/board/${question.id}/answer`, { text: '仅内网', resume: true })
  await waitRun(app, continuation.id, r => r.status === 'succeeded')
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  assert.deepEqual(await next.request(path(card), action(card)), click)
  assert.deepEqual(await next.request('/mail', send), receipt)
  assert.equal((await next.request('/tasks'))[0].runs.length, 2)
  const delivered = await progress(next, agentId, waiting.id, '现在怎么样', 1)
  assert.equal(delivered.task.phase, '已交回')
  assert.deepEqual(delivered.task.questions, [])
  assert.deepEqual(delivered.task.deliveryIds, [continuation.id])
  assert.equal(delivered.task.latestDeliveryRunId, continuation.id)
  assert.equal(delivered.task.acceptedRunId, null)
  const sibling = await ask(next, agentId, '现在怎么样', first.id)
  assert.ok(sibling.sessionId)
  assert.doesNotMatch(calls(next.dir).at(-1)!.input, /工作 #1/)
})

test('按来源另建项目工作：只给相关项目名和编号，登记目录失效回滚，原工作不动，建档覆盖旧引用', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId, projectId } = await prepare(app)
  await app.request('/projects', { path: app.second })
  await app.request('/tasks', { goal: '原项目工作', projectId })
  await app.request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const old = await app.request('/tasks')
  const named = await ask(app, agentId, '在订单看板项目检查首屏')
  assert.equal(named.handoff?.brief.projectId, projectId)
  const other = await ask(app, agentId, '越界项目测试')
  assert.equal(other.handoff, undefined)
  const card = await ask(app, agentId, '按工作 #1 在同一项目另建首屏检查')
  assert.equal(card.handoff?.project, '订单看板', card.answer ?? '')
  const input = JSON.stringify(calls(app.dir).at(-1)!.messages)
  assert.ok(input.includes('订单看板') && !input.includes(app.project) && !input.includes('库存查询'))
  renameSync(app.project, app.project + '-gone')
  await assert.rejects(app.request(path(card), action(card)), /目录/)
  assert.deepEqual(await app.request('/tasks'), old)
  const receipt = await app.request(path(card), action(card, 'record'))
  assert.equal(receipt.taskId, 2)
  const [created, origin] = await app.request('/tasks')
  assert.deepEqual(origin, old[0])
  assert.equal(created.projectId, projectId)
  assert.equal(created.ownerAgentId, null)
  assert.deepEqual(created.runs, [])
  assert.deepEqual(created.teamChanges, [])
  await assert.rejects(app.request(path(card), action(card)))
  const follow = await progress(app, agentId, card.id, '现在怎么样？', 2)
  assert.match(follow.task.summary, /工作 #2 · 检查订单首屏/)
  assert.equal(follow.task.projectId, projectId)
  assert.deepEqual(follow.task.runs, [])
  const source = await progress(app, agentId, follow.id, '#1 呢？', 1)
  assert.match(source.task.summary, /工作 #1 · 原项目工作/)
  const sibling = await progress(app, agentId, follow.id, '现在呢？', 2)
  assert.match(sibling.task.summary, /工作 #2 · 检查订单首屏/)
  assert.doesNotMatch(JSON.stringify(sibling.task), /原项目工作/)
  assert.deepEqual(await app.request('/tasks'), [created, origin])
  assert.equal((await ask(app, agentId, '现在怎么样？')).handoff, undefined)
})

test('写入边界：旧版本、普通问答、引用、无关收件人、工具许可、取消、越界字段都不授权', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const { id } = await app.request('/agents', colleague)
  const unclear = await ask(app, id, '那就交给你做')
  assert.equal(unclear.handoff, undefined)
  assert.match(unclear.answer!, /请确认/)
  const capability = await ask(app, id, '你能关闭 Issue 吗？')
  assert.match(capability.answer!, /没有.*连接器/)
  assert.equal(capability.handoff, undefined)
  assert.equal((await ask(app, id, '转述确认')).answer, '确认交办')
  const copied = await ask(app, id, '整封复制测试 比较离线方案，私下的备注不要转发。')
  assert.equal(copied.handoff, undefined)
  assert.match(copied.answer!, /不能整封复制/)
  writeFileSync(join(app.dir, 'mcp.json'), JSON.stringify({ mcpServers: { fixture: {
    command: process.execPath, args: [join(process.cwd(), 'test/mcp-fixture.mjs'), '确认交办'], readOnly: ['lookup'],
  } } }))
  const card = await ask(app, id, '工具提议测试')
  assert.equal(JSON.parse(readFileSync(join(app.dir, 'calls.jsonl'), 'utf8')).name, 'lookup')
  assert.equal(card.answer, '确认交办')
  assert.equal(card.handoff?.status, 'pending')
  assert.deepEqual(await app.request('/tasks'), [])
  const cmd = action(card)
  await app.request(`/mail/${card.id}/tools`, { confirmTools: false })
  for (const question of ['确认交办？', '“确认交办”', '他说确认交办', '不要确认交办', '确认交办\n然后验收', '好', '全部允许', '请问可以吗']) {
    assert.equal(handoffCommand(question), undefined)
    await assert.rejects(app.request('/mail', { requestId: crypto.randomUUID(), agentId: id, question, replyTo: card.id, handoffRevision: cmd.revision }))
  }
  await assert.rejects(app.request(path(capability), cmd))
  await assert.rejects(app.request(path(card), { ...cmd, agentId: 1 }))
  await assert.rejects(app.request(path(card), { ...cmd, projectId: 1 }))
  for (const bad of [{ cwd: app.project }, { projectId: 99 }, { ownerAgentId: 500 }, { consultantIds: [id] }, { participantIds: [99] }, { presetId: 'missing' }]) {
    await assert.rejects(app.request(path(card), { ...cmd, action: 'edit', brief: { ...card.handoff!.brief, ...bad } }))
  }
  const edited = await app.request(path(card), { ...cmd, action: 'edit', brief: { ...card.handoff!.brief, goal: '只看恢复' } })
  await assert.rejects(app.request(path(card), cmd))
  await app.request(path(card), { ...cmd, revision: edited.revision, action: 'cancel' })
  await assert.rejects(app.request(path(card), { ...cmd, revision: edited.revision }))
  const record = await ask(app, id, '只建档比较离线方案')
  await assert.rejects(app.request(path(record), action(record)))
  await ask(app, id, '先不要办', record.id)
  await assert.rejects(app.request(path(record), action(record, 'record')))
  const deleted = await ask(app, id, '请比较离线方案')
  await app.request(`/agents/${id}/delete`, {})
  await assert.rejects(app.request(path(deleted), action(deleted)))
  assert.deepEqual(await app.request('/tasks'), [])
  for (const question of ['成员 #3', '项目 #3', 'GitHub #3', 'issue #3', '工单 #3', 'GitHub Issue #2、#3', '工单：#2，#3 和 #4']) {
    assert.deepEqual(workReference(question, undefined, () => undefined).ids, [])
  }
})

test('事务写回失败不留任务与执行；预设变化要求重审，参与与分工分开，模型失败可查', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const other = await app.request('/agents', colleague)
  const third = await app.request('/agents', { ...colleague, name: '远山' })
  const card = await ask(app, agentId, '请比较离线方案')
  const body = action(card)
  const config = '/agents/1/profile'
  const profile = await app.request(config)
  await app.request(config, { ...profile, presets: [{ id: 'custom', name: '离线', description: '', model: { provider: 'lab', model: 'missing' }, options: {} }] })
  const edited = await app.request(path(card), { ...body, action: 'edit', brief: { ...card.handoff!.brief,
    participantIds: [other.id], consultantIds: [third.id], presetId: 'custom' } })
  const confirm = { ...body, revision: edited.revision }
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  db.exec(`CREATE TRIGGER no_receipt BEFORE UPDATE OF handoff ON mail BEGIN SELECT RAISE(ABORT,'回执故障'); END`)
  await assert.rejects(app.request(path(card), confirm), /回执故障/)
  assert.deepEqual(await app.request('/tasks'), [])
  assert.equal(calls(app.dir).length, 1)
  db.exec('DROP TRIGGER no_receipt')
  const [a, b] = await Promise.all([app.request(path(card), confirm), app.request(path(card), confirm)])
  assert.equal(a.runId, b.runId)
  const run = await waitRun(app, a.runId, r => r.status === 'failed')
  const [task] = await app.request('/tasks')
  assert.equal(task.runs.length, 1)
  assert.deepEqual(task.participantIds, [other.id])
  assert.deepEqual(run.consultants.map(a => a.id), [third.id])
  assert.equal(task.teamChanges[0].id, run.transferId)
  assert.notEqual(task.teamChanges.at(-1).id, run.transferId)
  assert.equal(run.presetId, 'custom')
  const failed = await progress(app, agentId, card.id, '现在怎么样', 1)
  assert.equal(failed.task.phase, '需跟进')
  assert.match(failed.task.summary, /工作 #1 · 比较离线方案[\s\S]*执行失败/)
  assert.equal(failed.task.runs[0].id, run.id)
  assert.equal(failed.task.runs[0].status, 'failed')
  assert.deepEqual(failed.task.deliveryIds, [])
  assert.equal(failed.task.runs[0].error, undefined)
  assert.ok(run.error && !failed.task.summary.includes(run.error))
  const stale = await ask(app, agentId, '请比较离线方案')
  await app.request(config, { ...await app.request(config), base: { instructions: '更新后的要求' } })
  await assert.rejects(app.request(path(stale), action(stale)), /配置已变/)
})

test('项目转交绑定登记范围并启动真实副本，嵌套隔离不可用时明确跳过交付验证', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId, projectId } = await prepare(app)
  await app.request('/tasks', { goal: '来源工作', projectId })
  const card = await ask(app, agentId, '按工作 #1 在同一项目另建首屏检查')
  const confirmed = await app.request(path(card), action(card))
  const job = await waitRun(app, confirmed.runId, run => run.status !== 'running')
  assert.equal(job.taskId, 2)
  assert.equal(job.cwd, app.project)
  assert.equal(job.access, 'develop')
  assert.ok(job.transferId && job.autonomous)
  assert.equal(job.sourceRunId, null)
  if (job.status === 'failed' && /bwrap: Creating new namespace failed.*ENOSPC/.test(job.error ?? '')) {
    const failed = await progress(app, agentId, card.id, '现在怎么样', 2)
    assert.match(failed.task.summary, /工作 #2[\s\S]*执行失败/)
    assert.equal(failed.task.runs[0].id, job.id)
    assert.equal(failed.task.runs[0].status, 'failed')
    t.skip('项目已转交并运行，但 bwrap 嵌套命名空间不可用；需在支持环境验证交付')
    return
  }
  assert.equal(job.status, 'succeeded', job.error ?? '')
})

test('工单、成员和项目的编号不扩展原卡的工作读取权限；项目编号只选择登记项目', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const { id: projectId } = await app.request('/projects', { path: app.second })
  const card = await ask(app, agentId, '只建档比较离线方案')
  await app.request(path(card), action(card, 'record'))
  await app.request('/tasks', { goal: '其他工作的目标', projectId, context: '不应读到的背景' })
  for (const question of ['GitHub 上的 #2 这个 Issue 能关吗？', 'GitHub 的工单编号 #2 能关吗？', '项目编号 #2 下有什么？', '成员编号：#2 是谁？']) {
    const reply = await ask(app, agentId, question, card.id)
    const input = JSON.stringify(calls(app.dir).at(-1)!.messages)
    assert.doesNotMatch(input, /其他工作的目标|不应读到的背景/)
    assert.equal(input.includes('库存查询'), question.startsWith('项目编号'))
    const read = await ask(app, agentId, '那你查一下啊', reply.id)
    assert.match(read.answer!, /比较离线方案/)
    assert.doesNotMatch(read.answer!, /其他工作的目标|不应读到的背景/)
    assert.match(read.answer!, /只能查看本分支用户指明的工作/)
    const current = await progress(app, agentId, read.id, '现在怎么样', 1)
    assert.match(current.task.summary, /工作 #1 · 比较离线方案/)
    assert.doesNotMatch(JSON.stringify(current.task), /其他工作的目标|不应读到的背景/)
    const denied = await ask(app, agentId, '核对现行工作 task_get 2', reply.id)
    assert.match(denied.answer!, /只可操作/)
    assert.doesNotMatch(denied.answer!, /其他工作的目标|不应读到的背景/)
    assert.equal(denied.work, undefined)
    if (!question.startsWith('项目编号')) assert.equal((await ask(app, agentId, '越界项目测试', reply.id)).handoff, undefined)
  }
  assert.deepEqual(workReference('GitHub 上的 #2、#3 和工作 #4', undefined, () => undefined).ids, [4])
})

test('删除执行预设不影响非执行操作，文本仅建档也不再解析过期的收件人预设', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const pathProfile = `/agents/${agentId}/profile`
  const profile = await app.request(pathProfile)
  const custom = await app.request(pathProfile, { ...profile, defaultPresetId: 'old', presets: [{ id: 'old', name: '旧预设', description: '', options: {} }] })
  const card = await ask(app, agentId, '只建档比较离线方案')
  const propose = await ask(app, agentId, '请比较离线方案')
  await app.request(pathProfile, { ...profile, revision: custom.revision })
  await assert.rejects(app.request(path(propose), action(propose)), /预设/)
  await assert.rejects(app.request(path(card), action(card)), /仅建档/)
  await app.request(path(propose), action(propose, 'record'))
  const send = { requestId: 'record', agentId, replyTo: card.id, handoffRevision: card.handoff!.revision, question: '仅建档', presetId: 'old' }
  const receipt = await app.request('/mail', send)
  assert.deepEqual(await app.request('/mail', send), receipt)
  assert.match(receipt.answer, /工作 #2.*未启动/)
  assert.equal(calls(app.dir).length, 2)
  const tasks: Task[] = await app.request('/tasks')
  assert.equal(tasks.length, 2)
  assert.ok(tasks.every(task => !task.ownerAgentId && !task.runs.length))
})
