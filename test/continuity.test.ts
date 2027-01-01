import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { calls, launch, prepare, sessionFile, waitRun } from './fixture.ts'
import { sameProvider } from './work-provider.ts'

type App = Awaited<ReturnType<typeof launch>>

async function setup(app: App) {
  const config = await prepare(app)
  writeFileSync(join(app.project, 'version.txt'), 'original')
  for (const tag of 'ABCXY') writeFileSync(join(app.project, `private-${tag}.txt`), `私有尝试-${tag}`)
  await app.request('/tasks', { ...config, goal: '接续私有尝试' })
}

async function deliver(app: App, question?: string, sourceRunId?: string, agentId = 1) {
  const { id } = await app.request('/tasks/1/runs', { requestId: crypto.randomUUID(), agentId, question, sourceRunId })
  return waitRun(app, id, r => r.status === 'succeeded')
}

const report = (app: App, id: string) => app.request(`/runs/${id}/report`)

test('负责人并行从同一交付推进，原文件未写入新消息也只有一个写者，停止不影响分支，写者未知时重建', async t => {
  const gate = Promise.withResolvers<void>()
  let hold = false
  const app = await launch(undefined, { async beforeReply() { if (hold) await gate.promise } })
  t.after(() => gate.resolve())
  t.after(app.close)
  const { request } = app
  const { agentId } = await prepare(app)
  await request('/tasks', { goal: '检查工具名单' })
  const team = await request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const a = await deliver(app)
  const file = sessionFile(app.dir, a.sessionId!)
  const original = readFileSync(file, 'utf8')
  hold = true
  const start = () => request('/tasks/1/runs', { requestId: crypto.randomUUID(), transferId: team.teamChanges[0].id, agentId, autonomous: false })
  const first = await start()
  const one = await waitRun(app, first.id, r => r.status === 'running' && !!r.sessionMode && calls(app.dir).length === 2)
  assert.equal(readFileSync(file, 'utf8'), original)
  const second = await start()
  const two = await waitRun(app, second.id, r => r.status === 'running' && !!r.sessionMode)
  assert.equal(one.sessionId, a.sessionId)
  assert.notEqual(two.sessionId, a.sessionId)
  assert.equal(two.sessionFrom, a.id)
  assert.equal(two.sessionMode, 'fork')
  await request(`/runs/${one.id}/stop`, {})
  await waitRun(app, one.id, r => r.status === 'stopped')
  gate.resolve()
  await waitRun(app, two.id, r => r.status === 'succeeded')

  const prior = calls(app.dir)[1]
  assert.match(JSON.stringify(prior.messages), /已记录本次提交/)
  await request('/tasks/1/board', { requestId: 'check', kind: 'decision', text: '核对首版清单' })
  const retry = await deliver(app, '按原清单复查', a.id)
  assert.equal(retry.sessionMode, 'rebuild')
  assert.equal(retry.sessionFrom, a.id)
  assert.match(retry.recovery!, /写入者状态未知.*重建.*私有/)
  assert.notEqual(retry.sessionId, a.sessionId)
  assert.notEqual(retry.sessionId, two.sessionId)
  const { input, messages } = calls(app.dir).at(-1)!
  assert.ok(input.includes(`已有成果：${a.output}`))
  assert.match(input, /核对首版清单/)
  assert.ok(input.includes(`所选成果：${a.id}\n补充要求：按原清单复查`))
  assert.doesNotMatch(JSON.stringify(messages), /已记录本次提交|从指定交付/)
})

test('同一执行者连续补充，正常重启后仍有首轮私有尝试，三次执行可分别复核', async t => {
  const launchWorkbench = await sameProvider(t)
  const app = await launchWorkbench()
  await setup(app)
  const a = await deliver(app)
  const original = await report(app, a.id)
  const b = await deliver(app, 'B', a.id)
  await app.close()
  const next = await launchWorkbench()
  await next.request('/desk')
  assert.equal(calls(next.dir).length, 2)
  const c = await deliver(next, 'C', b.id)
  assert.ok(a.sessionId)
  assert.equal(b.sessionId, a.sessionId)
  assert.equal(c.sessionId, a.sessionId)
  assert.match(JSON.stringify(calls(next.dir)[2].messages), /私有尝试-A/)
  const [task] = await next.request('/tasks')
  assert.deepEqual(task.board, [])
  assert.deepEqual(task.runs, [c, b, a])
  assert.deepEqual(await report(next, a.id), original)
  for (const [run, tag] of [[a, 'A'], [b, 'B'], [c, 'C']] as const) {
    assert.equal(run.executor, '北辰')
    assert.equal(run.question, tag === 'A' ? null : tag)
    assert.equal(run.output, `交付说明 ${tag}`)
    const { events } = await report(next, run.id)
    assert.equal(events[0].result, `私有尝试-${tag}`)
    assert.equal(events[1].result, tag === 'A' ? 'original' : 'A')
  }
})

test('模型来源改变后按原交付和黑板重建，不把旧私有尝试送到新来源', async t => {
  const launchWorkbench = await sameProvider(t)
  const first = await launchWorkbench()
  await setup(first)
  const a = await deliver(first)
  assert.equal((await report(first, a.id)).events[0].result, '私有尝试-A')
  await first.request('/tasks/1/board', { kind: 'decision', requestId: 'keep', text: '保留首版格式' })
  await first.close()

  // The original provider still owns its port, so launch must bind a different one.
  const next = await launch(first.dir)
  t.after(next.close)
  const b = await deliver(next, 'B', a.id)
  assert.equal(b.sessionFrom, a.id)
  assert.equal(b.sessionMode, 'rebuild')
  assert.notEqual(b.sessionId, a.sessionId)
  assert.match(b.recovery!, /环境.*重建.*私有/)
  const requests = calls(next.dir)
  assert.equal(requests.length, 2)
  const rebuilt = requests[1]
  assert.match(rebuilt.input, /工作目标：接续私有尝试.*交付说明 A.*保留首版格式/s)
  assert.ok(rebuilt.input.includes(`所选成果：${a.id}\n补充要求：B`))
  assert.doesNotMatch(JSON.stringify(rebuilt.messages), /私有尝试-A|private-A\.txt/)
  assert.equal((await report(next, b.id)).events[1].result, 'A')
})

for (const status of ['stopped', 'failed']) test(`负责人执行 ${status} 后两次选阶段版本补充，各自从共享材料重建，不重放私有尝试`, async t => {
  let turns = 0
  const app = await launch(undefined, { async beforeReply() {
    if (++turns !== 4) return
    if (status === 'failed') throw Error('写入阶段版本后请求失败')
    await new Promise(() => {})
  } })
  t.after(app.close)
  await setup(app)
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: 1, participantIds: [] })
  const { id } = await app.request('/tasks/1/runs', { agentId: 1, transferId: team.teamChanges[0].id, autonomous: false, requestId: 'start' })
  if (status === 'stopped') {
    await waitRun(app, id, () => turns === 4)
    await app.request(`/runs/${id}/stop`, {})
  }
  const stage = await waitRun(app, id, r => r.status === status)
  assert.ok(stage.revision)
  assert.equal(stage.promptDeliveryState, 'received')
  assert.equal((await report(app, id)).events[0].result, '私有尝试-A')
  await app.request('/tasks/1/board', { requestId: 'decision', kind: 'decision', text: '沿用阶段版本' })
  const b = await deliver(app, 'B', id)
  const x = await deliver(app, 'X', id)
  assert.notEqual(b.sessionId, x.sessionId)
  const requests = calls(app.dir)
  assert.equal(requests.length, 3)
  for (const [run, tag, call] of [[b, 'B', requests[1]], [x, 'X', requests[2]]] as const) {
    assert.equal(run.sessionFrom, id)
    assert.equal(run.sessionMode, 'rebuild')
    assert.notEqual(run.sessionId, stage.sessionId)
    assert.match(run.recovery!, /会话位置.*重建.*私有/)
    assert.ok(call.input.includes(`接续版本：${stage.revision}`))
    assert.match(call.input, /工作目标：接续私有尝试.*沿用阶段版本/s)
    assert.ok(call.input.includes(`所选成果：${id}\n补充要求：${tag}`))
    assert.doesNotMatch(JSON.stringify(call.messages), /私有尝试-[AB]|交付说明 B/)
    const { events } = await report(app, run.id)
    assert.equal(events[0].result, `私有尝试-${tag}`)
    assert.equal(events[1].result, 'A')
  }
})

test('接续只追加未收到的工作材料；重启和分叉按各自结束位置同步', async t => {
  const launchWorkbench = await sameProvider(t)
  const app = await launchWorkbench()
  await setup(app)
  await app.request('/tasks/1/team', { revision: 0, ownerAgentId: 1, participantIds: [], note: '移交标记' })
  const post = (service: App, text: string, kind = 'decision') => service.request('/tasks/1/board', { requestId: text, kind, text })
  await post(app, '首批标记', 'note')
  const a = await deliver(app)
  await post(app, '决定甲')
  const b = await deliver(app, 'B', a.id)
  await app.close()
  const next = await launchWorkbench()
  await post(next, '决定乙')
  await deliver(next, 'C', b.id)
  await deliver(next, 'X', a.id)
  const [first, second, current, fork] = calls(app.dir)
  assert.match(first.input, /接续私有尝试.*移交标记.*首批标记/s)
  for (const call of [second, current, fork]) {
    assert.doesNotMatch(call.input, /接续私有尝试|移交标记|首批标记|交付说明|diff --git|original/)
    assert.match(JSON.stringify(call.messages), /首批标记.*私有尝试-A.*交付说明 A/s)
  }
  assert.match(second.input, /决定甲/)
  assert.doesNotMatch(current.input, /决定甲/)
  assert.match(current.input, /决定乙/)
  assert.match(fork.input, /决定甲.*决定乙/s)
  assert.doesNotMatch(JSON.stringify(fork.messages), /私有尝试-B|交付说明 B/)
})

test('已读和自己发出的黑板材料不再追加；读取后的发言和旧问题答复在重启后只同步一次', async t => {
  let round = 0
  const launchWorkbench = await sameProvider(t, { async beforeReply() {
    if (!round) return
    const text = round++ === 1 ? '执行中已读' : '读取后才收到'
    await app.request('/tasks/1/board', { kind: 'note', text, requestId: text })
  } })
  const app = await launchWorkbench()
  await prepare(app)
  await app.request('/agents', { name: '林深', role: '提问', provider: 'lab', model: 'lead' })
  await app.request('/tasks', { goal: '检查同步点' })
  const ask = await app.request('/tasks/1/runs', { agentId: 2, requestId: 'ask', consultantIds: [] })
  await waitRun(app, ask.id, r => r.status === 'succeeded')
  const [question] = (await app.request('/tasks'))[0].board
  round = 1
  const a = await deliver(app)
  assert.match(calls(app.dir)[1].input, /待决问题/)
  await app.request(`/board/${question.id}/answer`, { text: '旧问题答复', resume: false })
  round = 0
  await app.close()
  const next = await launchWorkbench()
  const b = await deliver(next, '继续', a.id)
  await deliver(next, '再继续', b.id)
  const [, , second, third] = calls(app.dir)
  assert.match(JSON.stringify(second.messages), /执行中已读.*本人已发布/s)
  assert.doesNotMatch(second.input, /执行中已读|本人已发布|待决问题/)
  assert.match(second.input, /已答复.*旧问题答复.*读取后才收到/s)
  assert.doesNotMatch(third.input, /旧问题答复|读取后才收到|本人已发布/)
})

for (const damaged of [false, true]) test(damaged
  ? '重启发现已回收的消息被改写，按当前黑板重建，不沿用旧私有过程'
  : '重启逐项核实同步点：同编号决定被修订、实际历史缺一条，其余不重发', async t => {
  const launchWorkbench = await sameProvider(t)
  const app = await launchWorkbench()
  await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单' })
  const post = (text: string) => app.request('/tasks/1/board', { kind: 'decision', requestId: text, text })
  await post('旧决定')
  if (damaged) await post('缺失标记')
  await post('已收到标记')
  const a = await deliver(app)
  if (!damaged) await post('缺失标记')
  await app.close()
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  db.prepare('UPDATE board SET text=? WHERE requestId=?').run('新决定', '旧决定')
  db.close()
  if (damaged) {
    const file = sessionFile(app.dir, a.sessionId!)
    writeFileSync(file, readFileSync(file, 'utf8').replace('缺失标记', '未保存'))
  }
  const next = await launchWorkbench()
  const b = await deliver(next, '补充', a.id)
  await deliver(next, '再补充', b.id)
  const [, revised, last] = calls(next.dir)
  assert.match(revised.input, /新决定.*缺失标记/s)
  if (damaged) {
    assert.equal(b.sessionMode, 'rebuild')
    assert.notEqual(b.sessionId, a.sessionId)
    assert.match(b.recovery!, /回收证明.*重建.*私有/)
    assert.match(revised.input, /检查工具名单.*已有成果.*已收到标记.*补充要求：补充/s)
    assert.ok(revised.input.includes(`所选成果：${a.id}`))
    assert.doesNotMatch(JSON.stringify(revised.messages), /未保存|旧决定/)
  } else {
    assert.equal(b.sessionId, a.sessionId)
    assert.doesNotMatch(revised.input, /旧决定|已收到标记|检查工具名单|已有成果/)
  }
  assert.doesNotMatch(last.input, /新决定|缺失标记|已收到标记/)
})

test('登记的结束位置与原消息断开时，不能当作已恢复或向较新的会话投递', async t => {
  const launchWorkbench = await sameProvider(t)
  const app = await launchWorkbench()
  await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单' })
  const a = await deliver(app)
  await deliver(app)
  await app.close()
  const file = sessionFile(app.dir, a.sessionId!)
  const lines = readFileSync(file, 'utf8').trim().split('\n')
  writeFileSync(file, lines.filter(line => JSON.parse(line).message?.role !== 'user').join('\n') + '\n')
  const next = await launchWorkbench()
  const { id } = await next.request('/tasks/1/runs', { requestId: 'more', question: '补充', sourceRunId: a.id, agentId: 1 })
  const run = await waitRun(next, id, r => r.status !== 'running')
  assert.equal(run.status, 'succeeded')
  assert.equal(run.sessionFrom, a.id)
  assert.equal(run.sessionMode, 'rebuild')
  assert.match(run.recovery!, /断链.*私有/)
  assert.notEqual(run.sessionId, a.sessionId)
  assert.equal(calls(next.dir).length, 3)
  assert.match(calls(next.dir)[2].input, /检查工具名单.*已有成果.*补充/s)
  await deliver(next, '再继续', run.id)
  assert.doesNotMatch(calls(next.dir)[3].input, /检查工具名单|已有成果/)
})

test('转回同一负责人不串入上批普通委派；新委派、换人和其他工作也不继承私有会话', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const { agentId } = await prepare(app)
  const other = await request('/agents', { name: '林深', role: '核对', provider: 'lab', model: 'scout' })
  await request('/tasks', { goal: '检查工具名单' })
  const transfer = (revision: number, ownerAgentId: number) => request('/tasks/1/team', { revision, ownerAgentId, participantIds: [] })
  await transfer(0, agentId)
  const a = await deliver(app)
  const b = await deliver(app, '原批次补充', a.id)
  assert.equal(a.sessionId, b.sessionId)
  await transfer(1, other.id)
  await transfer(2, agentId)
  const returned = await deliver(app, '新批次补充', b.id)
  const changed = await deliver(app, '换人', returned.id, other.id)
  await request('/tasks/1/accept', { runId: returned.id })
  const [accepted] = await request('/tasks')
  await request('/tasks/1/after-accept', { action: 'reopen', requestId: 'open', acceptanceId: accepted.acceptances[0].id })
  const reopened = await deliver(app)
  assert.equal(reopened.sessionId, returned.sessionId)
  const fresh = await deliver(app)
  await request('/tasks', { goal: '另一项工作' })
  const start = await request('/tasks/2/runs', { agentId, requestId: 'other' })
  const another = await waitRun(app, start.id, r => r.status === 'succeeded')
  assert.equal(new Set([b, returned, changed, fresh, another].map(r => r.sessionId)).size, 5)
  const requests = calls(app.dir)
  assert.doesNotMatch(JSON.stringify(requests[2].messages), /原批次补充/)
  for (const i of [3, 5, 6]) assert.doesNotMatch(JSON.stringify(requests[i].messages), /原批次补充|新批次补充/)
})

test('两次从 A 分叉，只取 A 的代码和私有尝试；同树的 B 可续用，验收 A 后重开仍从 A 开始', async t => {
  const app = await launch()
  t.after(app.close)
  await setup(app)
  const a = await deliver(app)
  const b = await deliver(app, 'B', a.id)
  assert.ok(a.revision && a.revision === b.revision)
  assert.notEqual(a.output, b.output)
  const x = await deliver(app, 'X', a.id)
  const y = await deliver(app, 'Y', a.id)
  assert.equal(new Set([a.sessionId, x.sessionId, y.sessionId]).size, 3)
  const c = await deliver(app, 'C', b.id)
  assert.equal(c.sessionId, b.sessionId)
  const history = () => JSON.stringify(calls(app.dir).at(-1)!.messages)
  assert.match(history(), /私有尝试-B/)
  assert.doesNotMatch(history(), /私有尝试-[XY]/)
  await app.request('/tasks/1/accept', { runId: a.id, revision: a.revision })
  const [accepted] = await app.request('/tasks')
  const receipt = await app.request('/tasks/1/after-accept', { action: 'reopen', requestId: 'open', acceptanceId: accepted.acceptances[0].id })
  const reopened = await deliver(app)
  const [current] = await app.request('/tasks')
  assert.equal(reopened.cycle, accepted.cycle)
  assert.equal(reopened.workRevision, receipt.entryId)
  assert.equal(current.workRevision, receipt.entryId)
  assert.notEqual(current.workRevision, accepted.workRevision)
  assert.equal(current.closedAt, null)
  assert.equal(current.startingRunId, a.id)
  assert.deepEqual(current.acceptances, accepted.acceptances)
  for (const [run, index] of [[x, 2], [y, 3], [reopened, 5]] as const) {
    const context = JSON.stringify(calls(app.dir)[index].messages)
    assert.match(context, /私有尝试-A/)
    assert.doesNotMatch(context, /私有尝试-[BCXY]|交付说明 [BCXY]/)
    assert.equal((await report(app, run.id)).events[1].result, 'A')
    assert.equal(run.sessionFrom, a.id)
    assert.equal(run.sessionMode, 'fork')
  }
})
