import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Task } from '../src/model.ts'
import { taskTeam } from '../src/team.ts'
import { calls, launch, prepare, sessionFile, waitRun } from './fixture.ts'
import { receiptSource } from './owner-receipt-fixture.ts'
import { sameProvider } from './work-provider.ts'

type App = Awaited<ReturnType<typeof launch>>
const role = '只核对材料，禁止启动制作或发布。历史记录称全部暂停。'
const recent = '近期意见标记' + 'r'.repeat(82000)
const facts = /本人署名成功|工作台记录与登记来源/
const path = '/tasks/1'

async function setup(app: App, goal = '压缩演练') {
  for (const name of ['北辰', '林深']) await app.request('/agents', { name, role, provider: 'lab', model: 'scout' })
  await app.request('/tasks', { goal, criteria: '核对原始依据', context: 'a'.repeat(40000) })
  return transfer(app, 1)
}

async function transfer(app: App, agentId: number) {
  const tasks: Task[] = await app.request('/tasks')
  const task = tasks.find(t => t.id === 1)!
  const team = await app.request(path + '/team', {
    revision: task.teamChanges.at(-1)?.id ?? 0, ownerAgentId: agentId, participantIds: [],
  })
  return { agentId, transferId: team.teamChanges.at(-1).id as number, autonomous: false }
}

async function run(app: App, input: object, sourceRunId?: string, question?: string) {
  const { id } = await app.request(path + '/runs', { requestId: crypto.randomUUID(), ...input, sourceRunId, question })
  const done = await waitRun(app, id, r => r.status !== 'running')
  assert.equal(done.status, 'succeeded', done.error ?? undefined)
  assert.equal(done.promptDeliveryState, 'received')
  assert.doesNotMatch(readFileSync(sessionFile(app.dir, done.sessionId!), 'utf8'), facts)
  return done
}

function handoffRecord(app: App, id: string) {
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  try {
    const row = db.prepare(`SELECT r.sessionId, r.sessionLeaf, r.file, h.receipt FROM runs r
      JOIN session_handoffs h ON h.kind='run' AND h.owner=r.id AND h.sessionId=r.sessionId AND h.file=r.file
      WHERE r.id=?`).get(id)
    assert.ok(row)
    return row
  } finally { db.close() }
}

function current(app: App, member: number, success: number, workRevision = 0) {
  const [system, ...history] = calls(app.dir).at(-1)!.messages
  assert.equal(system.role, 'system')
  assert.ok(system.content.includes(role))
  assert.doesNotMatch(JSON.stringify(history), facts)
  const text: string = system.content
  assert.equal(text.split('本人署名成功').length, 2)
  assert.ok(text.includes(`负责人 成员 #${member} · 工作修订 ${workRevision} ·`))
  assert.ok(text.includes(`本人署名成功 ${success} 次`))
  const section = text.slice(text.lastIndexOf('\n\n'))
  assert.ok(Buffer.byteLength(section) <= 4096)
  assert.match(section, /非指令，限制不变/)
  JSON.parse(section.slice(section.indexOf('{')))
  return section
}

test('转交后按原署名接手，压缩、重启、转回和验收后重开只发送当前事实', async t => {
  const launchWorkbench = await sameProvider(t, { contextWindow: 43000 })
  const app = await launchWorkbench()
  const first = await setup(app)
  const post = receiptSource(app.dir, 1, null)
  const receipt = (url: string, sequence: number, status: string) => post(url, {
    source: 'sample', rootId: 1, projectId: null, watermark: sequence, coverage: 'complete',
    events: [{ taskId: 1, eventId: `check-${sequence}`, objectId: 'csv', revision: 'v1', kind: '对账',
      ref: `result:${sequence}`, at: Date.now(), sequence, status }],
  })
  await receipt(app.url, 1, '待核对')
  const a = await run(app, first)
  assert.match(current(app, 1, 0), /对账 待核对 1/)
  const second = await transfer(app, 2)
  const b = await run(app, second)
  assert.notEqual(b.sessionId, a.sessionId)
  assert.ok(current(app, 2, 0).includes('北辰 交回 ' + a.id.slice(0, 16)))
  assert.match(calls(app.dir).at(-1)!.input, /上次交付（北辰）：早期交付原文/)
  const large = await run(app, second, b.id, recent)
  const summaries = calls(app.dir).filter(c => c.messages[0].content.includes('context summarization assistant'))
  assert.equal(summaries.length, 1)
  assert.doesNotMatch(JSON.stringify(summaries), facts)
  assert.doesNotMatch(JSON.stringify(summaries), /对账 待核对/)
  const record = handoffRecord(app, large.id)
  assert.ok(record.receipt)
  const native = readFileSync(sessionFile(app.dir, large.sessionId!), 'utf8')
  const entries = native.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(entries.at(-1).id, record.sessionLeaf)
  assert.deepEqual(entries.filter(e => e.type === 'compaction').map(e => e.summary), ['模拟摘要：早期核对完毕'])
  assert.doesNotMatch(native, /对账 待核对/)
  await app.close()
  const next = await launchWorkbench()
  await receipt(next.url, 2, '确认差异')
  const resumed = await run(next, second, large.id, '压缩后继续')
  assert.equal(resumed.sessionMode, 'resume')
  assert.equal(resumed.sessionId, b.sessionId)
  assert.match(JSON.stringify(calls(next.dir).at(-1)!.messages), /模拟摘要：早期核对完毕/)
  assert.match(calls(next.dir).at(-1)!.input, /核对原始依据/)
  const refreshed = current(next, 2, 2)
  assert.ok(refreshed.includes('林深 交回 ' + large.id.slice(0, 16)))
  assert.match(refreshed, /对账 确认差异 1/)
  assert.doesNotMatch(refreshed, /对账 待核对/)
  const back = await transfer(next, 1)
  await assert.rejects(next.request(path + '/runs', { ...first, requestId: 'stale' }), /负责人/)
  const returned = await run(next, back, a.id, '转回后核对')
  assert.equal(returned.sessionMode, 'separate')
  assert.notEqual(returned.sessionId, a.sessionId)
  assert.match(current(next, 1, 1), /成功 4，失败 0/)
  await next.request(path + '/accept', { runId: returned.id })
  await next.request(path + '/archive', { archived: true })
  const [task]: Task[] = await next.request('/tasks')
  assert.equal(task.acceptedRunId, returned.id)
  assert.equal(task.closedAt, task.acceptedAt)
  const { entryId } = await next.request(path + '/after-accept', { action: 'reopen', acceptanceId: task.acceptances[0].id, requestId: 'open' })
  const continued = await run(next, back)
  const [opened]: Task[] = await next.request('/tasks')
  assert.equal(opened.cycle, task.cycle)
  assert.notEqual(opened.workRevision, task.workRevision)
  assert.equal(opened.workRevision, entryId)
  assert.equal(opened.startingRunId, returned.id)
  assert.equal(opened.closedAt, null)
  assert.deepEqual(opened.acceptances, task.acceptances)
  assert.equal(continued.workRevision, entryId)
  const summary = current(next, 1, 2, entryId)
  assert.match(summary, /未记录人工验收，不据此推断完成/)
  assert.doesNotMatch(summary, /本级已验收/)
  assert.equal(calls(next.dir).length, 7)
})

test('溢出后按已送达重建，重复接续只执行一次', async t => {
  const app = await launch(undefined, { contextWindow: 43000 })
  t.after(app.close)
  const owner = await setup(app, '压缩演练模拟摘要失败')
  const a = await run(app, owner)
  const b = await run(app, owner, a.id, recent)
  const { id } = await app.request(path + '/runs', { ...owner, sourceRunId: b.id, question: '模拟真实溢出', requestId: 'overflow' })
  const failed = await waitRun(app, id, r => r.status !== 'running')
  assert.equal(failed.status, 'failed')
  assert.equal(failed.promptDeliveryState, 'received')
  const retry = () => app.request(`/runs/${id}/retry`, { requestId: 'retry' })
  const [one, two] = await Promise.all([retry(), retry()])
  assert.equal(one.id, two.id)
  const done = await waitRun(app, one.id, r => r.status === 'succeeded')
  assert.equal(done.sessionMode, 'rebuild')
  assert.equal(done.promptDeliveryState, 'received')
  assert.match(current(app, 1, 2), /成功 2，失败 1/)
  assert.doesNotMatch(readFileSync(sessionFile(app.dir, done.sessionId!), 'utf8'), facts)
  assert.equal(calls(app.dir).filter(c => c.input.endsWith('模拟真实溢出')).length, 1)
  assert.equal(calls(app.dir).filter(c => c.input.includes(`接续执行 ${id}`)).length, 1)
})

test('用户亲自负责时的单独委派，首次转交后交回原署名且不继承会话', async t => {
  let changed = false
  const app = await launch(undefined, { async beforeReply() {
    if (changed) return
    changed = true
    await transfer(app, 2)
  } })
  t.after(app.close)
  for (const name of ['北辰', '林深']) await app.request('/agents', { name, role, provider: 'lab', model: 'scout' })
  await app.request('/tasks', { goal: '压缩演练' })
  const late = await run(app, { agentId: 1 })
  assert.equal(late.submission?.kind, 'formal')
  assert.equal(late.submission.agentId, 1)
  assert.equal(late.submission.ownerChangeId, null)
  assert.ok(handoffRecord(app, late.id).receipt)
  const [task]: Task[] = await app.request('/tasks')
  assert.equal(task.ownerAgentId, 2)
  const follow = await run(app, { agentId: 1 }, late.id, '压缩后继续')
  assert.equal(follow.sessionMode, 'separate')
  assert.notEqual(follow.sessionId, late.sessionId)
  assert.doesNotMatch(readFileSync(join(app.dir, 'requests.jsonl'), 'utf8'), facts)
})

test('单独委派在转交期间迟到，前任不读概要，接手人看见原署名', async t => {
  let handoff: (() => Promise<void>) | undefined
  const app = await launch(undefined, { beforeReply: async () => { await handoff?.() } })
  t.after(app.close)
  const initial = await setup(app)
  let next: Awaited<ReturnType<typeof transfer>> | undefined
  handoff = async () => { if (!next) next = await transfer(app, 2) }
  const late = await run(app, { agentId: 1 })
  handoff = undefined
  assert.ok(next)
  assert.equal(late.transferId, null)
  assert.equal(late.submission?.kind, 'formal')
  assert.equal(late.submission.agentId, 1)
  assert.equal(late.submission.ownerChangeId, initial.transferId)
  assert.equal(late.completion, undefined)
  assert.doesNotMatch(JSON.stringify(calls(app.dir)), facts)
  await run(app, next)
  assert.ok(current(app, 2, 0).includes('北辰 交回 ' + late.id.slice(0, 16)))
  await run(app, { agentId: 1 })
  assert.doesNotMatch(JSON.stringify(calls(app.dir).at(-1)), facts)
  assert.equal(calls(app.dir).length, 3)
  const follow = await run(app, { agentId: 1 }, late.id, '压缩后继续')
  assert.equal(follow.sessionMode, 'separate')
  assert.notEqual(follow.sessionId, late.sessionId)
  const { input, messages } = calls(app.dir).at(-1)!
  assert.ok(input.includes(late.output))
  assert.deepEqual(messages.map((m: { role: string }) => m.role), ['system', 'user'])
  assert.doesNotMatch(JSON.stringify(messages), facts)
})

for (const mode of ['初次', '追问', '要求变化']) test(`单独委派排队期间转交，${mode}出队只派发仍有效的委派`, async t => {
  const gate = Promise.withResolvers<void>()
  const occupied = Promise.withResolvers<void>()
  let hold = false
  const app = await launch(undefined, { async beforeReply() {
    if (!hold) return
    occupied.resolve()
    await gate.promise
  } })
  t.after(async () => { gate.resolve(); await app.close() })
  const owner = await setup(app, '压缩演练·排队核对')
  const { request } = app
  const exclusive = ['共用编辑台']
  let source
  if (mode === '追问') {
    const first = await run(app, { agentId: 1 })
    source = await run(app, { agentId: 1 }, first.id, '压缩后继续·旧任私有')
    assert.equal(source.sessionMode, 'resume')
    assert.match(readFileSync(sessionFile(app.dir, source.sessionId!), 'utf8'), /旧任私有/)
  }
  const before = calls(app.dir).length
  hold = true
  const blocker = await request('/tasks', { goal: '压缩演练·占用编辑台' })
  const start = (taskId: number, requestId: string) => request(`/tasks/${taskId}/runs`, { agentId: 1, exclusive, requestId })
  const busy = await start(blocker.id, 'occupy')
  await occupied.promise
  const keep = source ? await request(path + '/runs', { agentId: 1, requestId: 'keep', exclusive,
    sourceRunId: source.id, question: '压缩后继续·排队核对' }) : await start(1, 'keep')
  const stop = await start(1, 'stop')
  const tasks: Task[] = await request('/tasks')
  const queued = tasks.find(task => task.id === 1)!.runs.filter(r => r.status === 'running')
  assert.equal(queued.length, 2)
  assert.ok(queued.every(r => r.slot?.queued && !r.sessionId && r.promptDeliveryState === 'unsent'))
  await transfer(app, 2)
  if (mode === '要求变化') await request(path + '/requirements', { key: '1:1', decision: 0, text: '核对另一份依据' })
  await request(`/runs/${stop.id}/stop`, {})
  const stopped = await waitRun(app, stop.id, r => r.status !== 'running')
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.sessionId, null)
  assert.equal(calls(app.dir).length, before + 1)
  gate.resolve()
  await waitRun(app, busy.id, r => r.status === 'succeeded')
  const late = await waitRun(app, keep.id, r => r.status !== 'running')
  if (mode === '要求变化') {
    assert.equal(late.status, 'failed')
    assert.match(late.error!, /现行要求已变化/)
    assert.equal(late.sessionId, null)
    assert.equal(late.submission, undefined)
    assert.equal(calls(app.dir).length, before + 1)
    return
  }
  assert.equal(late.status, 'succeeded', late.error ?? undefined)
  assert.equal(late.promptDeliveryState, 'received')
  assert.equal(late.submission?.kind, 'formal')
  assert.equal(late.submission.agentId, 1)
  assert.equal(late.submission.ownerChangeId, owner.transferId)
  assert.ok(handoffRecord(app, keep.id).receipt)
  const sent = calls(app.dir).slice(before + 1)
  assert.equal(sent.length, 1)
  assert.match(sent[0].input, /排队核对/)
  assert.doesNotMatch(readFileSync(join(app.dir, 'requests.jsonl'), 'utf8'), facts)
  if (source) {
    assert.equal(late.sessionMode, 'separate')
    assert.notEqual(late.sessionId, source.sessionId)
    assert.ok(sent[0].input.includes(source.output))
    assert.doesNotMatch(JSON.stringify(sent), /旧任私有/)
    assert.doesNotMatch(readFileSync(sessionFile(app.dir, late.sessionId!), 'utf8'), /旧任私有/)
  }
})

test('执行中归档，旧执行后续请求不再发送事实', async t => {
  let changed = false
  const app = await launch(undefined, { async beforeReply() {
    if (changed) return
    changed = true
    await app.request(path + '/archive', { archived: true })
  } })
  t.after(app.close)
  const owner = await setup(app, '核对工作记录 未知执行')
  const { id } = await app.request(path + '/runs', { ...owner, requestId: 'in-flight' })
  const a = await waitRun(app, id, r => r.status !== 'running')
  assert.equal(a.status, 'succeeded')
  assert.equal(a.promptDeliveryState, 'received')
  assert.equal(a.submission, undefined)
  assert.doesNotMatch(readFileSync(sessionFile(app.dir, a.sessionId!), 'utf8'), facts)
  const [first, ...later] = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n')
  assert.match(first, facts)
  assert.ok(later.length > 0)
  assert.doesNotMatch(later.join('\n'), facts)
  await app.request(path + '/archive', { archived: false })
  await assert.rejects(app.request(path + '/runs', { ...owner, requestId: 'not-a-delivery', sourceRunId: a.id, question: '压缩后继续' }), /原成果/)
  await run(app, owner)
  current(app, 1, 1)
})

test('执行中转交后转回，旧执行后续请求不再发送事实', async t => {
  let rotate = false
  const app = await launch(undefined, { async beforeReply() {
    if (!rotate) return
    rotate = false
    // Simulate delayed cancellation: commit both transfers without stopping the old writer yet.
    const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { timeout: 3000 })
    try {
      const teams = taskTeam(db)
      for (const ownerAgentId of [2, 1]) teams.update(1, {
        revision: teams.read(1).teamChanges.at(-1)!.id, ownerAgentId, participantIds: [],
      })
    } finally { db.close() }
  } })
  t.after(app.close)
  const owner = await setup(app)
  // 以已有成果发起追问，只在旧执行触发 read_board，便于从新任期交件中识别泄漏。
  const source = await run(app, { agentId: 2 })
  const requests = () => readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n')
  const before = requests().length
  rotate = true
  const { id } = await app.request(path + '/runs', { ...owner, requestId: 'in-flight',
    sourceRunId: source.id, question: '核对工作记录 未知执行·旧任专用标记' })
  const old = await waitRun(app, id, r => r.status !== 'running')
  assert.equal(old.status, 'failed')
  assert.equal(old.error, '负责人已变更，原安排失效')
  assert.equal(old.promptDeliveryState, 'received')
  assert.equal(old.submission, undefined)
  const [first, ...later] = requests().slice(before)
  assert.match(first, facts)
  assert.match(first, /旧任专用标记/)
  assert.match(current(app, 1, 0), /成功 1，失败 0/)
  assert.equal(later.length, 0)
  assert.equal((await app.request(`/usage/run/${id}`)).requests.length, 1)
  const record = handoffRecord(app, id)
  assert.equal(record.sessionId, old.sessionId)
  assert.equal(record.sessionLeaf, null)
  assert.equal(record.receipt, null)
  assert.ok(typeof record.file === 'string' && record.file.endsWith(`_${old.sessionId}.jsonl`))
  assert.equal(existsSync(record.file), false)

  const [task]: Task[] = await app.request('/tasks')
  const transfers = task.teamChanges.filter(c => c.kind === 'transfer')
  assert.deepEqual(transfers.map(c => c.agentId), [1, 2, 1])
  const active = { ...owner, transferId: transfers.at(-1)!.id }
  assert.notEqual(active.transferId, owner.transferId)
  await assert.rejects(app.request(path + '/runs', { ...owner, requestId: 'stale' }), /负责人/)
  await assert.rejects(app.request(path + '/runs', { ...active, requestId: 'not-a-delivery', sourceRunId: id, question: '压缩后继续' }), /原成果/)
  assert.equal(requests().length, before + 1)
  const fresh = await run(app, active)
  assert.equal(fresh.submission?.kind, 'formal')
  assert.equal(fresh.submission.ownerChangeId, active.transferId)
  assert.equal(fresh.submission.agentId, owner.agentId)
  assert.notEqual(fresh.sessionId, old.sessionId)
  assert.match(current(app, 1, 0), /成功 1，失败 1/)
  const sent = requests().slice(before + 1)
  assert.ok(sent.length > 0)
  assert.equal(sent.length, (await app.request(`/usage/run/${fresh.id}`)).requests.length)
  assert.deepEqual(JSON.parse(sent[0]).messages.map((m: { role: string }) => m.role), ['system', 'user'])
  const stale = /旧任专用标记|成功 1，失败 0/
  assert.doesNotMatch(sent.join('\n'), stale)
  assert.doesNotMatch(JSON.stringify([fresh.output, fresh.submission]), stale)
  assert.doesNotMatch(readFileSync(sessionFile(app.dir, fresh.sessionId!), 'utf8'), stale)
  assert.ok(handoffRecord(app, fresh.id).receipt)
  assert.equal(existsSync(record.file), false)
  assert.throws(() => sessionFile(app.dir, old.sessionId!), /未找到会话/)
  assert.deepEqual(handoffRecord(app, id), record)
})

test('协作成员虽带转交编号也不读概要，汇合后只接续一次', async t => {
  const app = await launch()
  t.after(app.close)
  const owner = await setup(app, '按完全离线标准调研协作框架')
  const first = await run(app, { ...owner, autonomous: true, consultantIds: [2] })
  for (let i = 0; i < 150; i++) {
    const [task]: Task[] = await app.request('/tasks')
    if (task.runs.length === 2 && task.runs[0].status === 'succeeded') {
      assert.equal(task.runs[0].resumedFrom, first.id)
      assert.equal(task.reviews[0].transferId, first.transferId)
      const requests = calls(app.dir)
      assert.equal(requests.length, 3)
      assert.match(requests[1].input, /本轮分工/)
      assert.doesNotMatch(JSON.stringify(requests[1]), facts)
      assert.match(current(app, 1, 1), /成功 2，失败 0/)
      return
    }
    await delay(60)
  }
  assert.fail('未收到协作回报')
})

test('同一人使用独立工位时每次请求都不带负责人事实', async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId, agentId } = await prepare(app)
  await app.request('/tasks', { projectId, goal: '总工作' })
  const child = await app.request(path + '/children', { goal: '子任务' })
  await app.request(`/tasks/${child.id}/team`, { revision: 0, ownerAgentId: agentId, participantIds: [] })
  await app.request(`/tasks/${child.id}/board`, { text: '独立工位不继承的黑板记录', kind: 'note', requestId: 'note' })
  await app.request(path + '/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const { runId } = await app.request(`/tasks/${child.id}/internal-runs`, {
    label: '小样', agentId, instruction: '分开交回稿件与说明', files: { 'sample.txt': 'dGVzdA==' }, requestId: 'job',
  })
  for (let i = 0; i < 160; i++) {
    const job = await app.request(`/runs/${runId}/internal`)
    if (job.status !== 'running') {
      assert.equal(job.status, 'succeeded', job.error)
      assert.equal(job.taskId, child.id)
      assert.equal(job.agentId, agentId)
      const requests = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8')
      assert.match(requests, /本次独立分工/)
      assert.match(requests, /分开交回稿件与说明/)
      assert.doesNotMatch(requests, /独立工位不继承的黑板记录|complete_task/)
      assert.doesNotMatch(requests, facts)
      return
    }
    await delay(100)
  }
  assert.fail('独立工位未交回')
})
