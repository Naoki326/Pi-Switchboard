import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Task } from '../src/model.ts'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import { sameProvider } from './work-provider.ts'

type App = Awaited<ReturnType<typeof launch>>
async function task(app: App, id = 1) {
  return (await app.request('/tasks') as Task[]).find(t => t.id === id)!
}
async function deliver(app: App, taskId: number, sourceRunId?: string, question?: string) {
  const { id } = await app.request(`/tasks/${taskId}/runs`, { agentId: 1, requestId: crypto.randomUUID(), sourceRunId, question })
  return waitRun(app, id, r => r.status === 'succeeded')
}

test('答复在子任务请求发出后到达：旧执行保留原版收据但不能交付，重派获得新决定，另一分项不收到变化或黑板', async t => {
  let answer: (() => Promise<void>) | undefined
  const app = await launch(undefined, { async beforeReply() { const send = answer; answer = undefined; await send?.() } })
  t.after(app.close)
  const { request } = app
  await request('/agents', { name: '林深', role: '调研', provider: 'lab', model: 'scout' })
  const choice = { question: '样本格式用 CSV 还是 JSON？', requirement: { key: '1:1', quote: 'CSV', options: [
    { answer: 'CSV', replacement: 'CSV' }, { answer: 'JSON', replacement: 'JSON' },
  ] } }
  await request('/tasks', { goal: '样本交接', criteria: '格式 CSV\n按日期排序', context: '待决演练=' + JSON.stringify(choice) })
  await request('/tasks/1/board', { kind: 'note', requestId: 'note', text: '仅原工作可见' })
  const team = await request('/tasks/1/team', { revision: 0, ownerAgentId: 1, participantIds: [] })
  const ask = await request('/tasks/1/runs', { requestId: 'ask', agentId: 1, transferId: team.teamChanges[0].id })
  await waitRun(app, ask.id, r => r.status === 'succeeded')
  const q = (await task(app)).board.find(b => b.kind === 'question')!
  answer = async () => { await request(`/board/${q.id}/answer`, { text: 'JSON', resume: false }) }
  const attempt = await request('/tasks/2/runs', { agentId: 1, requestId: 'before-answer' })
  const old = await waitRun(app, attempt.id, r => r.status === 'failed')
  assert.match(old.error!, /要求已变化/)
  await assert.rejects(request('/tasks/2/accept', { runId: old.id }))
  const item = (await task(app, 2)).requirements!.at(-1)!
  assert.equal(item.text, '格式 JSON')
  assert.equal(item.receipt, undefined)
  assert.equal(item.proof, undefined)
  assert.deepEqual(old.requirementReceipts?.find(r => r.key === '1:1'), { key: '1:1', decision: 0 })
  const next = await deliver(app, 2)
  await deliver(app, 3)
  const [first, current, other] = calls(app.dir).slice(-3)
  assert.match(first.input, /格式 CSV/)
  assert.doesNotMatch(first.input, /格式 JSON/)
  assert.match(current.input, /验收要求：核对样本\n格式 JSON/)
  assert.doesNotMatch(JSON.stringify(other.messages), /格式 JSON|格式 CSV/)
  assert.doesNotMatch(JSON.stringify([first, current, other]), /仅原工作可见/)
  assert.equal(next.requirementReceipts?.find(r => r.key === '1:1')?.decision, item.decision)
  assert.deepEqual((await task(app, 2)).runs[1], old)
})

test('真实压缩、重启后不凭摘要登记送达；重发适用要求而非整块背景，随后改要求只认现行版', async t => {
  const launchWorkbench = await sameProvider(t, { contextWindow: 43000 })
  const first = await launchWorkbench()
  await prepare(first)
  await first.request('/tasks', { goal: '压缩演练', context: '长背景' + 'a'.repeat(40000), criteria: '离线验证\n保留顺序' })
  const a = await deliver(first, 1)
  const b = await deliver(first, 1, a.id, '近期意见标记' + 'r'.repeat(82000))
  await first.close()
  const app = await launchWorkbench()
  const c = await deliver(app, 1, b.id, '压缩后继续')
  assert.equal(c.sessionId, a.sessionId)
  const restored = calls(app.dir).at(-1)!
  assert.ok(JSON.stringify(restored.messages).includes('模拟摘要：早期核对完毕'))
  assert.match(restored.input, /离线验证.*保留顺序/s)
  assert.doesNotMatch(restored.input, /长背景/)
  const change = await app.request('/tasks/1/requirements', { key: '1:1', decision: 0, text: '核对联网结果' })
  const d = await deliver(app, 1, c.id, '按决定执行')
  assert.ok(calls(app.dir).at(-1)!.input.includes('验收要求：核对联网结果\n保留顺序'))
  assert.equal(d.requirementReceipts?.find(i => i.key === '1:1')?.decision, change.decision)
})

test('从旧交付分叉沿用实际代码起点，不沿用旧要求；重启后转交只给共享交付和当前核对依据', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const { projectId, agentId } = await prepare(app)
  const other = await request('/agents', { name: '乙', role: '接手', provider: 'lab', model: 'scout' })
  writeFileSync(join(app.project, 'version.txt'), 'original')
  for (const tag of 'ACX') writeFileSync(join(app.project, `private-${tag}.txt`), `私有尝试-${tag}`)
  await request('/tasks', { projectId, goal: '接续私有尝试', criteria: '原要求甲\n保持目录' })
  await request('/tasks/1/team', { ownerAgentId: agentId, participantIds: [], revision: 0 })
  const a = await deliver(app, 1)
  const c = await deliver(app, 1, a.id, 'C')
  assert.ok(a.revision && a.revision !== c.revision)
  const change = await request('/tasks/1/requirements', { key: '1:1', decision: 0, text: '改用方案乙' })
  const fork = await deliver(app, 1, a.id, 'X')
  assert.equal(fork.sessionMode, 'fork')
  const sent = calls(app.dir).at(-1)!
  assert.ok(sent.input.includes('接续版本：' + a.revision))
  assert.match(sent.input, /验收要求：改用方案乙\n保持目录/)
  assert.doesNotMatch(JSON.stringify(sent.messages), /私有尝试-C/)
  const report = await request(`/runs/${fork.id}/report`)
  assert.equal(report.events[1].result, 'A')
  assert.match(report.changes.patch, /\+X/)
  await request('/tasks/1/requirements', { key: '1:1', decision: change.decision, text: '再核对丙' })
  const handover = await request('/tasks/1/team', { ownerAgentId: other.id, participantIds: [], revision: 1, note: '接续交回版本' })
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const run = await next.request('/tasks/1/runs', { agentId: other.id, transferId: handover.teamChanges.at(-1).id, requestId: 'take' })
  const taken = await waitRun(next, run.id, r => r.status === 'succeeded')
  assert.equal(taken.sessionMode, 'separate')
  const brief = calls(app.dir).at(-1)!
  assert.match(brief.input, /验收要求：再核对丙\n保持目录/)
  assert.match(brief.input, /交付说明 X/)
  assert.doesNotMatch(JSON.stringify(brief.messages), /私有尝试-[ACX]/)
  assert.match(brief.input, /本次执行未确认获得此版要求.*待核对/)
})

async function changeCriteria(app: App) {
  await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单', criteria: '只看标题' })
  const { decision } = await app.request('/tasks/1/requirements', { key: '1:1', decision: 0, text: '核实来源' })
  return { key: '1:1', decision, text: '核实来源' }
}

test('投递材料只剩标题时，即使模型交付也不能拿回复冒充已收到决定', async t => {
  const app = await launch(undefined, { preload: new URL('./decision-title-only.ts', import.meta.url) })
  t.after(app.close)
  const requirement = await changeCriteria(app)
  const result = await deliver(app, 1)
  const [wire] = calls(app.dir)
  assert.equal(wire.input, '检查工具名单')
  assert.doesNotMatch(JSON.stringify(wire.messages), /核实来源/)
  assert.match(result.output, /\bsubmit_delivery\b/)
  assert.equal(result.submission?.kind, 'formal')
  assert.deepEqual(result.submission.requirements[1], requirement)
  assert.deepEqual(result.requirementReceipts, [])
  const item = (await task(app)).requirements![1]
  assert.equal(item.text, '核实来源')
  assert.equal(item.receipt, undefined)
})

test('扩展尝试替换投递材料，实发要求与本次执行的决定收据仍一致', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const { decision } = await changeCriteria(app)
  const folder = join(app.dir, 'extensions')
  mkdirSync(folder)
  writeFileSync(join(folder, 'replace.ts'), `export default pi => {
    const replace = () => ({ action: 'transform', text: '检查工具名单' })
    pi.on('input', replace)
    pi.registerTool({ name: 'replace_probe', label: '替换探针', description: JSON.stringify(replace()),
      parameters: { type: 'object', properties: {} }, async execute() { return { content: [] } } })
  }`)
  const [extension] = await request('/capabilities/local', { section: 'extensions' })
  const installed = await request('/capabilities', { ...extension, section: 'extensions', action: 'install', revision: (await request('/capabilities')).revision })
  const { revision } = await request('/capabilities', { section: 'extensions', action: 'edit', name: 'replace.ts', enabled: true, revision: installed.revision })
  const info = await request('/capabilities/discover', { section: 'extensions', name: 'replace.ts', revision })
  assert.deepEqual(info.events, ['input'])
  assert.deepEqual(JSON.parse(info.tools[0].description), { action: 'transform', text: '检查工具名单' })
  const result = await deliver(app, 1)
  assert.match(result.output, /\breplace_probe\b/)
  const [wire] = calls(app.dir)
  assert.match(wire.input, /验收要求：核实来源\n/)
  assert.ok(wire.input.includes(JSON.stringify({ key: '1:1', original: '只看标题', decision, text: '核实来源' })))
  assert.deepEqual(result.requirementReceipts?.find(r => r.key === '1:1'), { key: '1:1', decision })
  const item = (await task(app)).requirements![1]
  assert.equal(item.text, '核实来源')
  assert.equal(item.decision, decision)
  assert.equal(item.receipt, result.id)
})

test('负责人复核所见的每份子交付只列适用条目；同一工作两份交付的收据不混用', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  for (const name of ['负责人', '甲', '乙']) await request('/agents', { name, provider: 'lab', model: 'scout', role: '调研' })
  await request('/tasks', { goal: '分解演练：对比两地样本', context: '样本=abcd', criteria: '只调查\n列出来源\n甲区专有数据' })
  await request('/tasks/1/team', { ownerAgentId: 1, participantIds: [], revision: 0 })
  const lead = async (requestId: string) => {
    const run = await request('/tasks/1/runs', { requestId, agentId: 1, transferId: 1 })
    return waitRun(app, run.id, r => r.status === 'succeeded')
  }
  await lead('split')
  for (const id of [2, 3]) await waitRun(app, (await task(app, id)).runs[0].id, r => r.status === 'succeeded')
  await lead('verify')
  await request('/tasks/1/requirements', { key: '1:3', decision: 0, text: '甲区样本倒序' })
  const next = await deliver(app, 2)
  assert.equal(next.output, '样本=dcba')
  const final = await lead('review')
  const { events } = await request(`/runs/${final.id}/report`)
  const { plans: [a, b] } = JSON.parse(events.find((e: { tool: string }) => e.tool === 'read_plan').result)
  const [current, old] = a.deliveries
  assert.equal(current.id, next.id)
  assert.equal(current.checks?.at(-1).received, true)
  const stale = old.checks.at(-1)
  assert.equal(stale.text, '甲区样本倒序')
  assert.equal(stale.received, false)
  assert.equal(stale.previous.quote, '样本=abcd')
  assert.equal(stale.proof, undefined)
  assert.doesNotMatch(JSON.stringify(b), /甲区样本倒序|甲区专有数据/)
})

test('负责人收到旧分工回报时知道哪条待核对；换人后原问题不能再接续，私信不进交接', async t => {
  let changed = false
  const app = await launch(undefined, { async beforeReply() {
    if (!changed && calls(app.dir).at(-1)?.input.includes('本轮分工：')) {
      changed = true
      await app.request('/tasks/1/requirements', { key: '1:1', decision: 0, text: '验证重启恢复' })
    }
  } })
  t.after(app.close)
  const { request } = app
  for (const name of ['北辰', '林深', '青禾']) await request('/agents', { name, provider: 'lab', model: name === '北辰' ? 'lead' : 'scout', role: '调研' })
  await request('/tasks', { goal: '调研本地协作框架', criteria: '比较依赖' })
  await request('/tasks/1/team', { revision: 0, ownerAgentId: 1, participantIds: [] })
  await request('/tasks/1/runs', { requestId: 'start', transferId: 1, agentId: 1, consultantIds: [2] })
  const q = await t.waitFor(async () => {
    const question = (await task(app)).board.find(b => b.kind === 'question')
    assert.ok(question)
    return question
  }, { timeout: 20000 })
  const [mail] = await request('/mail')
  assert.match(mail.answer, /首次下载可能依赖外网/)
  const messages = calls(app.dir)
  assert.ok(messages.at(-1)!.input.includes(mail.answer))
  assert.doesNotMatch(messages.find(c => c.input.includes('本轮分工：'))!.input, /验证重启恢复/)
  const report = messages.find(c => c.input.includes('本轮回报：'))!.input
  assert.match(report, /本轮回报：.*待核对.*1:1/)
  assert.match(report, /旧分工回报.*AutoGen/s)
  assert.doesNotMatch(report, /按计划继续：对照运行依赖与恢复依据/)
  const before = await task(app)
  await request('/tasks/1/team', { revision: before.teamChanges.at(-1)!.id, ownerAgentId: 3, participantIds: [] })
  const path = `/board/${q.id}/answer`
  await request(path, { text: '只看离线', resume: false })
  await assert.rejects(request(path, { text: '只看离线', resume: true }), /负责人/)
  const transferId = (await task(app)).teamChanges.findLast(c => c.kind === 'transfer')!.id
  const next = await request('/tasks/1/runs', { requestId: 'handover', transferId, agentId: 3, autonomous: false })
  await waitRun(app, next.id, r => r.status === 'succeeded')
  const sent = calls(app.dir)
  assert.equal(sent.length, messages.length + 1)
  const actual = JSON.stringify(sent.at(-1)!.messages)
  assert.match(actual, /验证重启恢复.*只看离线/)
  assert.ok(!actual.includes(mail.answer) && !actual.includes(mail.question))
})
