import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { historicalDeliveries } from './historical-deliveries.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { calls, launch, prepare, sessionFile, waitRun } from './fixture.ts'
import type { Mail } from '../src/mail.ts'
import type { Task } from '../src/model.ts'
import { workReference } from '../src/mail-work.ts'

const key = () => crypto.randomUUID()
const pendingQuestions = (reply: Mail) => JSON.parse(JSON.parse(reply.answer!).content[0].text).questions

async function setup(t: TestContext, model = 'scout', beforeReply?: () => Promise<void>) {
  const app = await launch(undefined, { beforeReply })
  t.after(app.close)
  const { request } = app
  const { agentId } = await prepare(app, app.project, model)
  const contact = (await request('/agents', { name: '青禾', role: '复核', provider: 'lab', model: 'scout' })).id
  for (const goal of ['订单优化','登录改造','订单优化']) await request('/tasks', { goal })
  await request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [contact] })
  const send = async (question: string, prior?: Mail, agent = contact): Promise<Mail> => {
    const { id } = await request('/mail', { requestId: key(), agentId: agent, question, replyTo: prior?.id })
    let mail: Mail = await request(`/mail/${id}/wake`, {})
    for (let i = 0; mail.status === 'running' && i < 400; i++) {
      await delay(50)
      mail = (await request('/mail')).find((m: Mail) => m.id === id)
    }
    assert.equal(mail.status, 'succeeded', mail.error ?? question)
    return mail
  }
  // The lab follow-up calls task_get without introducing a new work reference.
  const ask = async (question: string, prior?: Mail, id = 1, agent = contact) => {
    const original = await send(question, prior, agent)
    assert.equal(original.work, undefined)
    const reply = await send(`核对现行工作 task_get ${id}`, original, agent)
    assert.deepEqual(reply.work?.ids, [id], reply.answer ?? question)
    return reply
  }
  const search = async (question: string, keyword: string, prior?: Mail) =>
    send(`核对现行工作 task_search ${keyword}`, await send(question, prior))
  const task = async (id = 1): Promise<Task> => (await request('/tasks')).find((t: Task) => t.id === id)
  const card = async (m: Mail, id = 1) => {
    const path = `/mail/${m.id}/work/${id}`
    const { stamp } = await request(path)
    return (command: object, extra?: object) => request(path, { stamp, agentId: m.agentId, command, ...extra })
  }
  return { ...app, contact, agentId, task, send, ask, search, card }
}

test('限定原分支、按名消歧、多工作与后置工单限定；答复正文不是工作目标', async t => {
  const app = await setup(t, 'lead')
  const { ask, send, search, card, task, request } = app
  const run = await request('/tasks/2/runs', { agentId: app.agentId, requestId: key(), consultantIds: [] })
  await waitRun(app, run.id, r => r.status === 'succeeded')
  const matches = await search('请查工作：订单', '订单')
  assert.deepEqual(matches.work?.ids, [3,1]); assert.ok(matches.work?.candidates)
  assert.deepEqual(workReference('请解释交办背景', matches, () => undefined).ids, [])
  await assert.rejects(card(matches, 2))
  const login = await search('登录改造的进度怎么样？', '登录改造', matches)
  assert.deepEqual(login.work?.ids, [2])
  assert.deepEqual((await search('归档支付改造', '支付改造', login)).work?.ids, [])
  const numbered = await ask('查 #1 和登录改造的状态')
  const named = await send('核对现行工作 task_search 登录改造', numbered)
  assert.deepEqual([numbered.work?.ids, named.work?.ids], [[1], [2]])
  const only = await send('工作编号 ２', login)
  assert.deepEqual((await send('核对现行工作 task_get 2', only)).work?.ids, [2])
  const text = '先做“订单优化”，#3 也别动'
  const question = `答复问题 #1：${text}`
  assert.deepEqual(workReference(question, only, () => undefined).ids, [2])
  const answer = await ask(question, only, 2)
  assert.deepEqual(pendingQuestions(answer), [{ id: 1, runId: run.id }])
  await assert.rejects(card(answer, 1)); await assert.rejects(card(answer, 3))
  await (await card(answer, 2))({ action: 'answer', questionId: 1, text, resume: false })
  assert.equal((await task(2)).board.find(b => b.id === 1)?.answer, text)
  await ask('刚才那项工作进度如何', only, 2)
  assert.deepEqual((await search('把登录改造转交给青禾', '登录改造', matches)).work?.ids, [2])
  for (const id of [1, 2]) await request(`/tasks/${id}/requirements`, {
    key: `${id}:0`, decision: 0, text: `本期${(await task(id)).goal}`,
  })
  const multi = await search('把 #1 和 #2 都归档', '本期')
  assert.deepEqual(multi.work?.ids, [2,1])
  const before = calls(app.dir)
  const first = await card(multi), second = await card(multi, 2)
  await first({ action: 'archive' }); assert.ok((await task()).archivedAt); assert.equal((await task(2)).archivedAt, null)
  await second({ action: 'archive' }); assert.ok((await task(2)).archivedAt)
  assert.deepEqual(calls(app.dir), before)
  const receipt = (await request('/mail')).find((m: Mail) => m.id === multi.id)
  assert.deepEqual(workReference('进度', receipt, () => undefined).ids, [1,2])
  const progress = await send('进度', receipt)
  for (const id of [1, 2]) assert.deepEqual((await send(`核对现行工作 task_get ${id}`, progress)).work?.ids, [id])
  for (const q of ['查 #2（GitHub Issue）的进度', '查一下 #2 在 GitHub 上的原始要求是什么','GitHub 上的 #1、#2','工单 #2']) {
    assert.deepEqual(workReference(q, undefined, () => undefined).ids, [])
  }
  const external = await send('查一下 #2 在 GitHub 上的原始要求是什么')
  assert.equal(external.work, undefined)
  assert.doesNotMatch(calls(app.dir).at(-1)!.input, /登录改造|负责人：/)
  assert.equal((await request('/tasks')).length, 3)
})

test('非负责人话题：跨卡并发与同卡重放、答复与继续只启动一次；验收后归档恢复', async t => {
  const app = await setup(t)
  const { ask, task, card, contact, agentId } = app
  const m = await ask('请启动工作 #1，私下备注不要转发')
  assert.match(JSON.stringify(calls(app.dir).at(-1)!.messages), /私下备注/)
  const run = await card(m), other = await card(await ask('启动 #1', undefined, 1, agentId))
  const cmd = { action: 'start', agentId, presetId: null, consultantIds: [] }
  await assert.rejects(run({ ...cmd, agentId: contact }))
  await assert.rejects(run(cmd, { agentId }))
  await assert.rejects(run({ ...cmd, repairTransferId: 1 }))
  await assert.rejects(run({ action: 'release' }))
  const beforeRun = calls(app.dir).length
  const [a,b] = await Promise.all([run(cmd), run(cmd)])
  assert.deepEqual(a,b)
  await assert.rejects(other(cmd), /变化/)
  await assert.rejects(run({ action: 'archive' }), /已提交/)
  const first = await waitRun(app, a.runs[0], r => r.status === 'succeeded')
  assert.equal(first.agentId, agentId); assert.equal((await task()).ownerAgentId, agentId)
  assert.equal((await task()).runs.length, 1)
  const q = (await task()).board.find(b => b.kind === 'question')!
  const firstCalls = calls(app.dir).slice(beforeRun)
  const answer = await ask(`答复问题 #${q.id}：仅内网`, m)
  assert.deepEqual(pendingQuestions(answer), [{ id: q.id, runId: first.id }])
  const record = await card(answer)
  await assert.rejects(record({ action: 'answer', questionId: q.id+1, text: '不应提交', resume: true }))
  await record({ action: 'answer', questionId: q.id, text: '仅内网', resume: false })
  assert.equal((await task()).runs.length, 1)
  const resume = await card(await ask('按答复继续', answer))
  const beforeResume = calls(app.dir).length
  const [r,s] = await Promise.all([resume({ action: 'resume', questionId: q.id }), resume({ action: 'resume', questionId: q.id })])
  assert.deepEqual(r,s)
  const done = await waitRun(app, r.runs[0], row => row.status === 'succeeded')
  assert.equal(done.replyTo, q.id); assert.equal((await task()).runs.length, 2)
  const resumedCalls = calls(app.dir).slice(beforeResume)
  assert.ok(firstCalls.length && resumedCalls.length)
  assert.doesNotMatch(JSON.stringify([firstCalls, resumedCalls, (await task()).board]), /私下备注/)
  const accept = await card(await ask('验收 #1'))
  await assert.rejects(accept({ action: 'accept', runId: first.id, revision: null }))
  await accept({ action: 'accept', runId: done.id, revision: null })
  await (await card(await ask('归档 #1')))({ action: 'archive' })
  await (await card(await ask('恢复 #1')))({ action: 'restore' })
  const final = await task(); assert.equal(final.acceptedRunId, done.id); assert.equal(final.archivedAt, null)
  assert.equal((await run(cmd)).runs[0], first.id)
  // A mail confirmation must create the same durable receipt as the work page.
  assert.deepEqual(final.acceptances.map(a => [a.cycle, a.runId, a.actor, a.acceptedAt]), [[0, done.id, '我', final.acceptedAt]])
  const receipt = await app.request('/tasks/1/after-accept', { action: 'reopen', acceptanceId: final.acceptances[0].id, requestId: key() })
  const reopened = await task()
  assert.equal(reopened.cycle, final.cycle)
  assert.equal(reopened.workRevision, receipt.entryId)
  assert.notEqual(reopened.workRevision, final.workRevision)
  assert.equal(reopened.closedAt, null)
  assert.equal(reopened.startingRunId, done.id)
  assert.deepEqual(reopened.acceptances, final.acceptances)
  const again = await card(await ask('验收 #1'))
  await assert.rejects(again({ action: 'accept', runId: done.id, revision: null }), /本轮/)
  assert.deepEqual(await task(), reopened)
})

test('排队时从私信转交，委派首投带现任和公开限制，不带给接手人的私信', async t => {
  const occupied = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let hold = false
  const app = await setup(t, 'scout', async () => {
    if (!hold) return
    occupied.resolve()
    await release.promise
  })
  const { request, agentId, contact, task } = app
  const original = (await task()).teamChanges.find(c => c.kind === 'transfer')!
  const mail = await app.ask('把工作 #1 交给青禾。仅给青禾的私信：客户代号蓝鲸。')
  const ledger = () => readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n')
  assert.match(ledger().join('\n'), /客户代号蓝鲸/)
  const start = (id: number) => request(`/tasks/${id}/runs`, {
    agentId, requestId: key(), exclusive: ['订单编辑台'], collaborate: false,
  })
  const note = '给订单执行者：只调查，不改代码。'
  hold = true
  const busy = await start(2)
  await occupied.promise
  const queued = await start(1)
  try {
    const [run] = (await task()).runs
    assert.ok(run.slot?.queued && !run.sessionId && run.promptDeliveryState === 'unsent')
    await (await app.card(mail))({ action: 'transfer', ownerAgentId: contact, note })
    await request('/tasks/1/board', { kind: 'decision', text: '禁止导出原始订单', requestId: key() })
  } finally { release.resolve() }
  await waitRun(app, busy.id, r => r.status === 'succeeded')
  const done = await waitRun(app, queued.id, r => r.status === 'succeeded')
  assert.equal(done.submission?.kind, 'formal')
  assert.equal(done.submission.agentId, agentId)
  assert.equal(done.submission.ownerChangeId, original.id)
  assert.equal(done.transferId, null)
  const current = await task()
  assert.equal(current.ownerAgentId, contact)
  const sent = ledger().filter(line => line.includes('工作目标：订单优化'))
  assert.ok(sent.length > 0)
  assert.doesNotMatch(sent.join('\n'), /客户代号蓝鲸|本人署名成功|complete_task/)
  const first = JSON.parse(sent[0]).messages
  assert.deepEqual(first.map((m: { role: string }) => m.role), ['system', 'user'])
  const input = JSON.stringify(first[1].content)
  assert.match(input, /禁止导出原始订单/)
  assert.match(input, /委派后发生转交，原委派不变。当前负责人：青禾。持续参与：无/)
  assert.doesNotMatch(input, /负责人：北辰。持续参与：青禾/)
  assert.ok(input.includes(note))
  assert.ok(input.includes(current.teamChanges.findLast(c => c.kind === 'transfer')!.createdAt))
})

test('私信明确委派在转交后仍按原指令署名交付，不移交私信或执行过程', async t => {
  let handoff: (() => Promise<void>) | undefined
  const app = await setup(t, 'scout', async () => { await handoff?.() })
  const { agentId, contact, request } = app
  const send = await app.card(await app.ask('委派 #1，私信内文不要转发'))
  const initial = (await app.task()).teamChanges
  const item = { agentId, presetId: null, text: '压缩后继续，只核对订单样本' }
  const ledger = () => readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n')
  const before = ledger().length
  assert.match(ledger().join('\n'), /私信内文/)
  handoff = async () => {
    handoff = undefined
    await request('/tasks/1/team', { revision: initial.at(-1)!.id, ownerAgentId: contact, participantIds: [] })
  }
  const { runs: [id] } = await send({ action: 'delegate', assignments: [item] })
  const late = await waitRun(app, id, r => r.status !== 'running')
  assert.equal(late.assignment, item.text)
  assert.equal(late.transferId, null)
  assert.equal((await app.task()).ownerAgentId, contact)
  const sent = ledger().slice(before).join('\n')
  assert.ok(sent.includes('本次具体委派：' + item.text))
  assert.doesNotMatch(sent, /私信内文|本人署名成功|工作台记录与登记来源/)
  assert.equal(late.status, 'succeeded', late.error ?? undefined)
  assert.equal(late.submission?.kind, 'formal')
  assert.equal(late.submission.agentId, agentId)
  assert.equal(late.submission.ownerChangeId, initial.find(c => c.kind === 'transfer')!.id)
  assert.doesNotMatch(readFileSync(sessionFile(app.dir, late.sessionId!), 'utf8'), /私信内文/)
  const fresh = await request('/tasks/1/runs', { agentId, requestId: key(), sourceRunId: id, question: '压缩后继续' })
  const follow = await waitRun(app, fresh.id, r => r.status === 'succeeded')
  assert.equal(follow.sessionMode, 'separate')
  assert.notEqual(follow.sessionId, late.sessionId)
  assert.doesNotMatch(JSON.stringify(calls(app.dir).at(-1)), /私信内文|只核对订单样本/)
})

test('分工范围在按答复继续时保留；并行委派整笔失败无执行；转交后不能凭旧卡启动', async t => {
  const app = await setup(t, 'lead')
  const { card, ask, agentId, contact, task } = app
  const send = await card(await ask('分工 #1'))
  const item = { agentId, presetId: null, text: '只查订单加载，不检查登录' }
  const stale = await card(await ask('启动 #1'))
  const before = calls(app.dir)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite')); t.after(() => db.close())
  await assert.rejects(send({ action: 'delegate', assignments: [item, { ...item, agentId: 999 }] }))
  db.exec(`CREATE TRIGGER fail_receipt BEFORE UPDATE OF work ON mail BEGIN SELECT RAISE(ABORT,'回执故障'); END`)
  await assert.rejects(send({ action: 'delegate', assignments: [item] }), /回执故障/)
  db.exec('DROP TRIGGER fail_receipt')
  assert.deepEqual((await task()).runs, []); assert.deepEqual(calls(app.dir), before)
  const result = await send({ action: 'delegate', assignments: [item] })
  await waitRun(app, result.runs[0], r => r.status === 'succeeded')
  const q = (await task()).board.find(b => b.kind === 'question')!
  const resume = await card(await ask('答复 #1'))
  const r = await resume({ action: 'answer', questionId: q.id, text: '只读', resume: true })
  const resumed = await waitRun(app, r.runs[0], r => r.status === 'succeeded')
  assert.equal(resumed.sessionFrom, result.runs[0])
  assert.equal(resumed.assignment, item.text)
  const continuation = calls(app.dir).at(-1)!
  assert.ok(JSON.stringify(continuation.messages).includes(`本次具体委派：${item.text}`))
  assert.match(continuation.input, /本次继续依据：只读/)
  const change = await card(await ask('转交 #1 给青禾'))
  await change({ action: 'transfer', ownerAgentId: contact, note: '选定的交接' })
  assert.equal((await task()).ownerAgentId, contact); assert.deepEqual((await task()).participantIds, [])
  await assert.rejects(stale({ action: 'start', agentId, presetId: null, consultantIds: [] }), /变化/)
  const letter = await app.request('/mail', { requestId: key(), agentId, question: '上线 #1 abcdef12，冲突交给你处理' })
  const direct = await app.request(`/mail/${letter.id}/wake`, {})
  assert.equal(direct.status, 'failed'); assert.match(direct.error!, /当前负责人/)
  assert.equal(db.prepare('SELECT count(*) n FROM releases').get()?.n, 0)
})

test('实版退回：跨工作、错版、过期版拒绝，重启重试只记一条决定；停止只针对选定执行', async t => {
  const app = await setup(t)
  const { card, ask, task, agentId, contact } = app
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => { if (db.isOpen) db.close() })
  const runId = key(), revision = 'ab12'.repeat(10)
  const insert = db.prepare(`INSERT INTO runs(id,taskId,requestId,executor,startedAt,status,agentId,revision,role,provider,model)
    SELECT ?,1,?,name,?,'succeeded',id,?,role,provider,model FROM agents WHERE id=?`)
  insert.run(runId, key(), new Date().toISOString(), revision, agentId)
  historicalDeliveries(db, [runId])
  const letter = await ask('退回 #1')
  const path = `/mail/${letter.id}/work/1`
  const { stamp } = await app.request(path)
  const cmd = { action: 'reject', runId, revision, text: '需要补充手机验证' }
  const reject = await card(letter)
  await assert.rejects(reject({ ...cmd, revision: 'wrong' }))
  const crossTask = await card(await ask('退回 #2', undefined, 2), 2)
  await assert.rejects(crossTask(cmd), /交付和版本/)
  const stale = await card(await ask('验收 #1'))
  const [a,b] = await Promise.all([reject(cmd),reject(cmd)]); assert.deepEqual(a,b)
  await assert.rejects(stale({ action: 'accept', runId, revision }), /变化/)
  const { board } = await task()
  assert.equal(board.length, 1)
  assert.equal(board[0].kind, 'decision')
  assert.ok(board[0].text.includes(cmd.text))
  const x = key(), y = key()
  for (const id of [x,y]) {
    const now = new Date().toISOString()
    insert.run(id, key(), now, null, agentId)
    db.prepare(`INSERT INTO runs(id,taskId,requestId,executor,startedAt,status,agentId,parentRunId,assignment)
      SELECT ?,1,?,name,?,'running',id,?,'核对手机验证' FROM agents WHERE id=?`).run(key(), key(), now, id, contact)
    db.prepare("UPDATE runs SET nextStep='等反馈' WHERE id=?").run(id)
  }
  // 让另一项工作收尾，在选停前触发一次接续核对。
  const other = await app.request('/tasks/2/runs', { agentId, requestId: key() })
  await waitRun(app, other.id, r => r.status === 'succeeded')
  const stop = await card(await ask('停止 #1'))
  await assert.rejects(stop({ action: 'stop', runId }))
  await stop({ action: 'stop', runId: y })
  const { runs } = await task()
  assert.equal(runs.find(r => r.id === x)?.status, 'succeeded')
  assert.equal(runs.find(r => r.id === y)?.status, 'stopped')
  assert.ok(!runs.some(r => r.resumedFrom))
  db.close(); await app.close()
  const next = await launch(app.dir); t.after(next.close)
  assert.deepEqual(await next.request(path, { agentId: letter.agentId, stamp, command: cmd }), a)
  const restarted: Task = (await next.request('/tasks')).at(-1)
  const resumed = restarted.runs.filter(r => r.resumedFrom)
  assert.deepEqual(resumed.map(r => r.resumedFrom), [x])
  await waitRun(next, resumed[0].id, r => r.status === 'succeeded')
  assert.deepEqual((await next.request('/tasks')).at(-1).board, board)
})

test('多资源项目从私聊独立复核所选交付，原资源移除后拒绝复核', { timeout: 35000 }, async t => {
  const app = await setup(t)
  const { request, ask, card, agentId, contact, task } = app
  await request('/tasks/1/project', { fromProjectId: null, projectId: 1 })
  const { id } = await request('/tasks/1/runs', { agentId, requestId: key() })
  const source = await waitRun(app, id, r => r.status === 'succeeded')
  const route = '/projects/1/resources'
  const { resources: [original] } = await request(route, { path: app.second })
  const command = { action: 'review', runId: id, revision: source.revision, text: '独立验证', agentId: contact, presetId: null }
  const review = await card(await ask('复核 #1'))
  await review(command)
  await t.waitFor(async () => assert.equal((await task()).reviews[0].status, 'succeeded'), { timeout: 12000 })
  assert.equal((await task()).reviews[0].parentRunId, id)
  await request(route, { id: original.id, revision: original.revision, remove: true })
  const again = await card(await ask('复核 #1'))
  await assert.rejects(again(command), /资源已变化|当前项目/)
  assert.equal((await task()).reviews.length, 1)
})

test('真实委派、独立复核及停止：停止复核不撤销交付，补充绑定原成果', async t => {
  const app = await setup(t)
  const { request, ask, card, agentId, contact, task } = app
  const slow = (await request('/agents', { name: '星河', role: '独立验证', provider: 'lab', model: 'review' })).id
  const start = await card(await ask('分工 #1'))
  const { runs } = await start({ action: 'delegate', assignments: [agentId,contact].map(id => ({ agentId: id, text: '核对 ' + id, presetId: null })) })
  await Promise.all(runs.map((id: string) => waitRun(app,id,r => r.status === 'succeeded')))
  const source = { runId: runs[0], revision: null, text: '独立验证', presetId: null }
  const review = await card(await ask('复核 #1'))
  await assert.rejects(review({ action: 'review', ...source, agentId }))
  const [reviewId] = (await review({ action: 'review', ...source, agentId: slow })).runs
  const stop = await card(await ask('停止 #1'))
  await stop({ action: 'stop', runId: reviewId })
  for (let i = 0; i < 100 && (await task()).reviews[0].status === 'running'; i++) await delay(50)
  assert.equal((await task()).reviews[0].status,'stopped')
  const again = await card(await ask('请青禾复核 #1'))
  await again({ action: 'review', ...source, agentId: contact })
  for (let i = 0; i < 100 && (await task()).reviews[0].status === 'running'; i++) await delay(50)
  const reviewed = await task()
  assert.equal(reviewed.reviews[0].parentRunId, source.runId)
  assert.equal(reviewed.runs.length, 2)
  assert.match(reviewed.board.at(-1)!.text, /复核「独立验证」/)
  const supplement = await card(await ask('要求补充 #1'))
  const next = await supplement({ action: 'supplement', ...source, agentId: contact })
  const run = await waitRun(app, next.runs[0], r => r.status === 'succeeded')
  assert.equal(run.sourceRunId, runs[0]); assert.equal(run.transferId,null); assert.equal(run.autonomous,false)
})

test('旧授权、迟到卡和过期预设：免费查询不降级为模型；越权操作无副作用', async t => {
  const app = await setup(t)
  const { ask, card, request, task, agentId, contact } = app
  const lookup = { agentId: contact, question: '查工作：登录改造', presetId: 'missing' }
  await assert.rejects(request('/mail', { ...lookup, requestId: key(), localOnly: true }), /旧版本地查询已停用/)
  await assert.rejects(request('/mail', { ...lookup, requestId: key() }), /预设/)
  for (const question of ['请解释数据库原理', '上线 #1 abcdef12，冲突交给你处理']) {
    await assert.rejects(request('/mail', { agentId, requestId:key(), question, localOnly:true }), /旧版本地查询已停用/)
  }
  const queued = await request('/mail', { requestId: key(), agentId: contact, question: lookup.question })
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  db.prepare('UPDATE mail SET work=? WHERE id=?').run(JSON.stringify({ ids: [2] }), queued.id)
  const search = await request(`/mail/${queued.id}/wake`, {})
  assert.equal(search.status, 'failed'); assert.match(search.error, /旧版本地查询已停用/)
  assert.deepEqual(search.work.ids, [2]); assert.equal(search.sessionId, null)
  assert.deepEqual(calls(app.dir), [])
  const first = await ask('启动 #1')
  const retired = await card(first)
  const next = await ask('现在呢？',first)
  const before = calls(app.dir)
  const cmd = { action:'start', agentId, presetId:null, consultantIds:[] }
  await assert.rejects(retired(cmd), /追问/)
  const current = await card(next)
  await request(`/agents/${agentId}`, { name:'北辰', role:'职责变更', provider:'lab', model:'lead' })
  await assert.rejects(current(cmd), /变化/)
  assert.deepEqual(calls(app.dir), before)
  assert.deepEqual((await task()).runs, [])
  const start = await card(await ask('启动 #1'))
  const r = await start(cmd)
  await waitRun(app,r.runs[0], r => r.status === 'succeeded')
  const q = (await task()).board.find(b => b.kind === 'question')!
  const read = await ask('工作 #1 有哪些待决问题？')
  assert.deepEqual(pendingQuestions(read), [{ id: q.id, runId: r.runs[0] }])
  const { task: selected }: { task: Task } = await request(`/mail/${read.id}/work/1`)
  assert.equal(selected.board.find(b => b.id === q.id)?.text, q.text)
  await (await card(read))({ action:'transfer', ownerAgentId:contact, note:'' })
  const answer = await card(await ask('答复 #1'))
  await assert.rejects(answer({ action:'answer', questionId:q.id, text:'读源码', resume:true }), /授权/)
  assert.equal((await task()).board.find(b => b.id === q.id)?.answer, null)
  await answer({ action:'answer', questionId:q.id, text:'读源码', resume:false })
  assert.equal((await task()).runs.length,1)
})
