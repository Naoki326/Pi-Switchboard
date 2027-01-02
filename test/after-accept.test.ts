import test from 'node:test'
import { legacyProjects } from './project-resource-fixture.ts'
import { mkdtempSync, readFileSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type { Desk, Task } from '../src/model.ts'
import { changes, summarize } from '../web/work.ts'
import { assignOwner, codeId, report, revision, seed } from './artifact-fixture.ts'
import { calls, launch, serve, waitRun } from './fixture.ts'
import { historicalDeliveries } from './historical-deliveries.ts'
import { historyFixture } from './version-fixture.ts'

const path = '/tasks/1'
const after = path + '/after-accept'
const read = async (app: Awaited<ReturnType<typeof launch>>): Promise<Task> =>
  (await app.request('/desk')).tasks.find((task: Task) => task.id === 1)

async function baseline(app: Awaited<ReturnType<typeof launch>>) {
  await seed(app)
  const owner = await assignOwner(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  db.exec("UPDATE tasks SET context='原始背景',criteria='原始标准' WHERE id=1")
  db.close()
  await app.request(path + '/board', { requestId: 'before', kind: 'decision', text: '原始决定' })
  // The user deliberately accepted the middle report, not the last code delivery.
  await assert.rejects(app.request(path + '/accept', { runId: 'report', latestRunId: 'report' }), /本轮/)
  await app.request(path + '/accept', { runId: 'report', latestRunId: codeId })
  await app.request(path + '/archive', { archived: true })
  const task = await read(app)
  const { id: acceptanceId } = task.acceptances[0]
  assert.equal(task.acceptances[0].runId, 'report')
  assert.ok(task.acceptedAt)
  assert.equal(task.closedAt, task.acceptedAt)
  assert.equal(task.workRevision, 0)
  assert.equal(task.startingRunId, null)
  const advance = { action: 'continue', acceptanceId, transferId: task.teamChanges[0].id,
    projectId: null, requestId: 'advance', text: '再检查前导零' }
  return { owner, task, acceptanceId, advance }
}

test('验收后讨论和重开：绑定原交付、保留负责人和决定、旧页面不能验收或退回上轮任何交付', async t => {
  const app = await launch()
  t.after(app.close)
  const { task, owner, acceptanceId, advance } = await baseline(app)
  const note = { action: 'note', text: '订单字段缺少说明', requestId: 'note', acceptanceId }
  const [a, b] = await Promise.all([app.request(after, note), app.request(after, note)])
  assert.deepEqual(a, b)
  await assert.rejects(app.request(after, { ...note, text: '改写' }), /内容不同/)
  await app.request(path + '/board', { requestId: 'reply', kind: 'note', text: '补充回复' })
  const discussed = await read(app)
  assert.deepEqual(discussed, { ...task, board: discussed.board })
  assert.equal(discussed.board.length, 3)
  assert.equal(discussed.board[1].runId, 'report')
  assert.equal(summarize(discussed).phase, '已验收')
  const open = { action: 'reopen', acceptanceId, requestId: 'open' }
  const receipt = await app.request(after, open)
  assert.deepEqual(await app.request(after, open), receipt)
  const reopened = await read(app)
  assert.equal(summarize(reopened).phase, '进行中')
  assert.equal(receipt.entryId, reopened.board.at(-1)!.id)
  assert.notEqual(receipt.entryId, discussed.workRevision)
  assert.deepEqual(reopened, { ...discussed, acceptedAt: null, acceptedRunId: null, archivedAt: null, closedAt: null,
    startingRunId: 'report', workRevision: receipt.entryId, board: reopened.board })
  assert.equal(reopened.board.length, 4)
  assert.deepEqual(calls(app.dir), [])
  await assert.rejects(app.request(after, advance), /状态已变化/)
  await assert.rejects(app.request(path + '/accept', { runId: 'report' }), /本轮/)
  await assert.rejects(app.request(path + '/reject', { runId: codeId, revision: revision.tree, reason: '旧页面' }))
  const { id } = await app.request(path + '/runs', { agentId: owner.id, transferId: advance.transferId,
    autonomous: false, consultantIds: [], requestId: 'resume' })
  await waitRun(app, id, r => r.status === 'succeeded')
  const pending = await read(app)
  assert.equal(pending.acceptedAt, null)
  assert.equal(pending.closedAt, null)
  assert.equal(pending.startingRunId, 'report')
  assert.equal(pending.runs[0].cycle, task.cycle)
  assert.equal(pending.runs[0].workRevision, receipt.entryId)
  assert.equal(pending.runs[0].submission?.kind, 'formal')
  assert.equal(summarize(pending).phase, '已交回')
  assert.equal(calls(app.dir).length, 1)
  const prompt = calls(app.dir)[0].input
  for (const part of [report, task.goal, task.context, task.criteria, note.text, '补充回复', '原始决定']) assert.ok(prompt.includes(part))
  assert.doesNotMatch(prompt, /交付说明：修复导出/)
  await assert.rejects(app.request(path + '/accept', { runId: codeId, revision: revision.tree }), /本轮/)
  await assert.rejects(app.request(path + '/accept', { runId: 'report' }), /本轮/)
  assert.deepEqual(await read(app), pending)
  await app.request(path + '/accept', { runId: id })
  assert.equal((await read(app)).acceptedRunId, id)
})

test('继续推进：重试只启动一次，原负责人收到指定全文和新要求，两次验收及正文跨重开和重启均可查', async t => {
  const app = await launch()
  t.after(app.close)
  const { task, owner, advance } = await baseline(app)
  const [a, b] = await Promise.all([app.request(after, advance), app.request(after, advance)])
  assert.deepEqual(a, b)
  assert.notEqual(a.id, task.acceptedRunId)
  await assert.rejects(app.request(after, { ...advance, text: '更改要求' }), /内容不同/)
  await assert.rejects(app.request(after, { ...advance, requestId: 'other' }), /状态已变化/)
  const run = await waitRun(app, a.id, r => r.status === 'succeeded')
  assert.equal(run.sourceRunId, 'report')
  assert.equal(run.transferId, advance.transferId)
  assert.equal(run.agentId, owner.id)
  assert.equal(run.presetId, 'verify')
  assert.equal(run.autonomous, false)
  assert.deepEqual(run.consultants, [])
  assert.equal(run.cwd, null)
  assert.equal(calls(app.dir).length, 1)
  for (const part of [report, task.goal, task.context, task.criteria, '原始决定', '补充要求：' + advance.text]) {
    assert.ok(calls(app.dir)[0].input.includes(part))
  }
  assert.equal(calls(app.dir)[0].input.split(advance.text).length, 2)
  const next = await read(app)
  assert.equal(next.acceptedAt, null)
  assert.equal(next.archivedAt, null)
  assert.equal(next.board.length, task.board.length + 1)
  assert.equal(next.closedAt, null)
  assert.equal(next.startingRunId, 'report')
  assert.equal(next.workRevision, a.entryId)
  assert.equal(run.workRevision, a.entryId)
  assert.equal(next.cycle, task.cycle)
  assert.equal(summarize(next).phase, '已交回')
  await assert.rejects(app.request(path + '/accept', { runId: 'report' }), /本轮/)
  await app.request(path + '/accept', { runId: a.id })
  await app.request(path + '/accept', { runId: a.id })
  const accepted = await read(app)
  assert.ok(accepted.acceptedAt)
  assert.equal(accepted.closedAt, accepted.acceptedAt)
  assert.deepEqual(accepted.acceptances[0], task.acceptances[0])
  assert.deepEqual(accepted.acceptances.map(r => [r.runId, r.actor, r.conclusion, r.acceptedAt]), [
    ['report', '我', '通过', task.acceptedAt], [a.id, '我', '通过', accepted.acceptedAt],
  ])
  await assert.rejects(app.request(after, { action: 'reopen', acceptanceId: advance.acceptanceId, requestId: 'late' }), /状态已变化/)
  const again = await app.request(after, { action: 'reopen', acceptanceId: accepted.acceptances[1].id, requestId: 'again' })
  await app.close()
  const restarted = await launch(app.dir)
  t.after(restarted.close)
  assert.deepEqual(await restarted.request(after, advance), a)
  const history = await read(restarted)
  assert.equal(history.cycle, task.cycle)
  assert.equal(history.workRevision, again.entryId)
  assert.notEqual(history.workRevision, next.workRevision)
  assert.equal(history.closedAt, null)
  assert.equal(history.startingRunId, a.id)
  assert.equal(summarize(history).phase, '进行中')
  assert.deepEqual(history.acceptances, accepted.acceptances)
  assert.deepEqual(history.runs, accepted.runs)
  assert.equal(changes(history).filter(c => c.action.includes('验收了')).length, 2)
  assert.equal((await restarted.request('/runs/report/report')).output, report)
  assert.equal((await restarted.request(`/runs/${a.id}/report`)).output, run.output)
  await assert.rejects(restarted.request(path + '/accept', { runId: a.id }), /本轮/)
  assert.equal(calls(app.dir).length, 1)
})

test('重开后两次交付指向同一代码树：旧请求不能关闭新修订，验收分别绑定各自的正文', async t => {
  const app = await launch()
  t.after(app.close)
  const { latest, git } = await historyFixture(app)
  const original = await read(app)
  const [first] = original.acceptances
  const reopened = await app.request(after, { action: 'reopen', acceptanceId: first.id, requestId: 'reopen' })

  // Synthetic second delivery: same Git tree, new run and report. No project execution.
  const id = crypto.randomUUID()
  const now = new Date().toISOString()
  git('update-ref', `refs/snapshots/${id}/${latest.tree}`, latest.tree)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  db.prepare(`INSERT INTO runs(id,requestId,taskId,cycle,workRevision,executor,agentId,startedAt,endedAt,status,output,cwd,access,revision)
    SELECT ?,?,r.taskId,t.cycle,t.workRevision,r.executor,r.agentId,?,?,'succeeded','复查结论：无需改代码',r.cwd,r.access,r.revision
    FROM runs r JOIN tasks t ON t.id=r.taskId WHERE r.id=?`).run(id, id, now, now, latest.runId)
  db.prepare('INSERT INTO revisions SELECT ?,data FROM revisions WHERE runId=?').run(id, latest.runId)
  historicalDeliveries(db, [id])

  const accept = (runId: string) => app.request(path + '/accept', { runId, revision: latest.tree, latestRunId: id })
  await assert.rejects(accept(latest.runId), /本轮/)
  const pending = await read(app)
  assert.equal(summarize(pending).phase, '已交回')
  assert.equal(pending.closedAt, null)
  assert.equal(pending.startingRunId, latest.runId)
  assert.equal(pending.workRevision, reopened.entryId)
  assert.equal(pending.cycle, original.cycle)
  assert.equal(pending.runs[0].workRevision, pending.workRevision)
  assert.notEqual(pending.runs[1].workRevision, pending.workRevision)
  assert.equal(pending.acceptedRunId, null)
  assert.deepEqual(pending.acceptances, [first])
  await accept(id)
  const accepted = await read(app)
  assert.equal(accepted.acceptedRunId, id)
  assert.deepEqual(accepted.acceptances[0], first)
  assert.deepEqual(accepted.acceptances.map(a => [a.runId, a.revision]), [[latest.runId, latest.tree], [id, latest.tree]])
  const reports = await Promise.all(accepted.acceptances.map(a => app.request(`/runs/${a.runId}/report`)))
  assert.deepEqual(reports.map(r => r.output), ['latest', '复查结论：无需改代码'])
  assert.deepEqual(reports[1].changes, reports[0].changes)
  assert.equal(reports[0].changes.tree, latest.tree)
})

test('越权、空要求、错项目、错负责人、成员已删除均不改状态、不留半条决定、不执行', async t => {
  const app = await launch()
  t.after(app.close)
  const { task, owner, advance } = await baseline(app)
  for (const patch of [{ agentId: 1 }, { cwd: app.project }, { autonomous: true }, { text: ' ' },
    { transferId: 99 }, { projectId: 2 }, { acceptanceId: 99 }, { requestId: 'before' }, { requestId: 'code' }]) {
    await assert.rejects(app.request(after, { ...advance, ...patch }))
  }
  await assert.rejects(app.request('/tasks/2/after-accept', advance))
  assert.deepEqual(await read(app), task)
  await app.request(`/agents/${owner.id}/delete`, {})
  const deleted = await read(app)
  await assert.rejects(app.request(after, advance), /成员/)
  assert.deepEqual(await read(app), deleted)
  assert.deepEqual(calls(app.dir), [])
})

test('升级旧代码交付：保留验收时间和版本，不猜测验收人；拒绝负责人沿新根推进，只读核对缺件回滚', async t => {
  const app = await launch()
  const { projectId, agentId, selected } = await historyFixture(app).finally(app.close)
  renameSync(app.project, app.project + '-old')
  renameSync(app.second, app.project)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  legacyProjects(join(app.dir, 'board.sqlite'))
  db.exec(`ALTER TABLE board DROP COLUMN acceptanceId;
    DROP TABLE acceptance_checks;
    DROP TABLE acceptances;
    DROP INDEX IF EXISTS tasks_by_parent;
    ALTER TABLE tasks DROP COLUMN parentTaskId;
    ALTER TABLE tasks DROP COLUMN canceledAt;
    ALTER TABLE tasks DROP COLUMN cycle;
    ALTER TABLE runs DROP COLUMN cycle;
    PRAGMA user_version=10;`)
  db.prepare("UPDATE tasks SET acceptedAt='2026-01-02',acceptedRunId=? WHERE id=1").run(selected.runId)
  const next = await launch(app.dir, { preload: new URL('./observe-workspace.ts', import.meta.url) })
  t.after(next.close)
  const task = await read(next)
  assert.equal(task.canceledAt, null)
  const [record] = task.acceptances
  assert.deepEqual(record, { id: 1, taskId: 1, cycle: 0, runId: selected.runId, revision: selected.tree,
    actor: null, acceptedAt: '2026-01-02', conclusion: '通过' })
  const request = { action: 'continue', text: '核对代码', transferId: task.teamChanges[0].id, projectId,
    acceptanceId: record.id, requestId: 'code-continue' }
  await assert.rejects(next.request(after, request), /原代码版本不属于当前项目/)
  assert.deepEqual(await read(next), task)
  await next.request(after, { action: 'reopen', acceptanceId: record.id, requestId: 'reopen' })
  const opened = await read(next)
  const inspect = { agentId, requestId: 'inspect', projectId }
  const saved = db.prepare('DELETE FROM revisions WHERE runId=? RETURNING data').get(selected.runId)!
  await assert.rejects(next.request(path + '/runs', inspect), /快照缺失/)
  assert.deepEqual(await read(next), opened)
  db.prepare('INSERT INTO revisions VALUES(?,?)').run(selected.runId, saved.data)
  const { id } = await next.request(path + '/runs', inspect)
  const run = await waitRun(next, id, r => r.status === 'failed')
  assert.match(run.error!, /仅观测工作区入参/)
  assert.equal(run.access, 'inspect')
  assert.equal(run.cwd, null)
  assert.equal(run.resourceId, null)
  const observed = JSON.parse(readFileSync(join(next.dir, 'observed.jsonl'), 'utf8'))
  assert.match(observed.cwd, /[\\/]inspection-[^\\/]+$/)
  assert.deepEqual(observed, { id, cwd: observed.cwd, prior: { root: id, base: selected.tree, tree: selected.tree, files: [], patch: '' } })
  const failed = await read(next)
  assert.equal(summarize(failed).phase, '需跟进')
  assert.deepEqual(failed.acceptances, task.acceptances)
  await assert.rejects(next.request(path + '/accept', { runId: id }))
  assert.deepEqual(calls(next.dir), [])
})

test('已绑定原根的负责人继续推进，验收快照缺失时回滚重开和决定', async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId, latest } = await historyFixture(app)
  const task = await read(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  db.prepare('DELETE FROM revisions WHERE runId=?').run(latest.runId)
  await assert.rejects(app.request(after, { action: 'continue', text: '核对代码', transferId: task.teamChanges[0].id,
    projectId, acceptanceId: task.acceptances[0].id, requestId: 'missing' }), /快照缺失/)
  assert.deepEqual(await read(app), task)
  assert.deepEqual(calls(app.dir), [])
})

test('本人负责不能把原交付人当作负责人；重开后上轮已答问题不再唤醒执行', async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const question = db.prepare(`INSERT INTO board(taskId,kind,author,runId,text,createdAt,answer,answeredAt)
    VALUES(1,'question','方乔','team','原问题',datetime('now'),'原答复',datetime('now'))`).run()
  await app.request(path + '/accept', { runId: 'report' })
  const original = await read(app)
  const { id: acceptanceId } = original.acceptances[0]
  await assert.rejects(app.request(after, { action: 'continue', acceptanceId, projectId: null,
    transferId: 1, text: '追加要求', requestId: 'continue' }), /负责人/)
  assert.deepEqual(await read(app), original)
  await app.request(after, { action: 'reopen', acceptanceId, requestId: 'open' })
  await assert.rejects(app.request(`/board/${question.lastInsertRowid}/answer`, { text: '原答复', resume: true }), /历史问题/)
  assert.equal(summarize(await read(app)).phase, '进行中')
  assert.deepEqual(calls(app.dir), [])
})

test('演练验收后可留言、继续一次、再验收和重开，不写普通库或放开开发权限', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'switchboard-practice-'))
  const app = await serve(dir, join(dir, 'empty'), false, true)
  t.after(app.close)
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  // Keep one read-only connection open to detect any commit by the ordinary server.
  const version = db.prepare('PRAGMA data_version')
  const before = version.get()
  const request = async (path: string, body?: object) => {
    const response = await fetch(app.url + '/practice/api' + path, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    if (!response.ok) throw Error(`${response.status} ${await response.text()}`)
    return response.json()
  }
  const practice = { ...app, request }
  const task = async (): Promise<Task> => (await request('/tasks'))[0]
  const desk: Desk = await request('/desk')
  assert.equal(desk.practice, 'active')
  const owner = desk.agents.find(a => a.name === '林深')!
  const author = desk.agents.find(a => a.name === '青禾')!
  await request('/tasks', { goal: '整理演练提纲' })
  await request(path + '/team', { revision: 0, ownerAgentId: owner.id, participantIds: [], note: '' })
  const first = await request(path + '/runs', { agentId: author.id, requestId: 'first' })
  await waitRun(practice, first.id, r => r.status === 'succeeded')
  await request(path + '/accept', { runId: first.id })
  const accepted = await task()
  const acceptanceId = accepted.acceptances[0].id
  await request(after, { action: 'note', acceptanceId, text: '缺少示例', requestId: 'note' })
  await request(path + '/board', { kind: 'note', text: '优先离线场景', requestId: 'reply' })
  const discussed = await task()
  assert.deepEqual(discussed, { ...accepted, board: discussed.board })
  assert.ok(discussed.board.some(e => e.runId === first.id && e.text.includes('缺少示例')))
  assert.ok(discussed.board.some(e => e.text === '优先离线场景'))
  const advance = { action: 'continue', acceptanceId, transferId: accepted.teamChanges[0].id,
    projectId: null, text: '补充离线示例', requestId: 'advance' }
  await assert.rejects(request(after), /^Error: 403 /)
  await assert.rejects(request(after, { ...advance, develop: true }), /^Error: 403 /)
  for (const blocked of ['/projects', '/agents', path + '/reject', after + '/extra']) {
    await assert.rejects(request(blocked, {}), /^Error: 403 /)
  }
  assert.deepEqual(await task(), discussed)
  const [a, b] = await Promise.all([request(after, advance), request(after, advance)])
  assert.deepEqual(a, b)
  const run = await waitRun(practice, a.id, r => r.status === 'succeeded')
  assert.equal(run.agentId, owner.id)
  assert.equal(run.sourceRunId, first.id)
  assert.equal(run.access, null)
  assert.equal(run.cwd, null)
  const returned = await task()
  assert.equal(summarize(returned).phase, '已交回')
  assert.equal(returned.closedAt, null)
  assert.equal(returned.startingRunId, first.id)
  assert.equal(returned.workRevision, a.entryId)
  assert.equal(run.workRevision, returned.workRevision)
  await request(path + '/accept', { runId: run.id })
  await request(after, { action: 'reopen', acceptanceId: (await task()).acceptances[1].id, requestId: 'open' })
  const reopened = await task()
  assert.equal(summarize(reopened).phase, '进行中')
  assert.equal(reopened.ownerAgentId, owner.id)
  assert.equal(reopened.startingRunId, run.id)
  assert.equal(reopened.closedAt, null)
  assert.notEqual(reopened.workRevision, returned.workRevision)
  assert.equal(reopened.cycle, accepted.cycle)
  assert.deepEqual(reopened.acceptances.map(r => r.runId), [first.id, run.id])
  assert.equal(reopened.runs.length, 2)
  const inputs = calls(join(dir, 'practice'))
  assert.deepEqual(inputs.map(c => c.model), [author.model, owner.model])
  for (const part of ['缺少示例', '优先离线场景', advance.text]) assert.ok(inputs[1].input.includes(part))
  assert.deepEqual(version.get(), before)
})
