import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { checkRound } from '../src/team-rounds.ts'
import { actionJournal, installActionReferences } from '../src/run-actions.ts'
import type { Task } from '../src/model.ts'
import { calls, launch } from './fixture.ts'

type App = Awaited<ReturnType<typeof launch>>
async function start(app: App, scenario = '') {
  for (const name of ['负责人', '甲', '乙', '丙', '丁', '范围外']) {
    await app.request('/agents', { name, role: '调查', provider: 'lab', model: name === '负责人' ? 'lead' : 'scout' })
  }
  await app.request('/tasks', { goal: '父项私有内容' })
  await app.request('/tasks/1/children', { goal: '嵌套调查演练' + scenario, ownerAgentId: 1 })
  const child = await until(app, () => true)
  return (await app.request('/tasks/2/runs', { agentId: 1, requestId: 'start', transferId: child.teamChanges[0].id,
    consultantIds: [2, 3, 4, 5], autonomous: true })).id as string
}
async function until(app: App, match: (task: Task) => boolean) {
  const end = Date.now() + 15000
  while (true) {
    const tasks: Task[] = await app.request('/tasks')
    assert.equal(tasks.length, 2)
    const child = tasks.find(t => t.parentTaskId === 1)!
    if (match(child)) return child
    if (Date.now() > end || child.runs.some(r => r.status === 'failed')) {
      throw Error(JSON.stringify([...child.runs, ...child.reviews].map(r => [r.assignment, r.status, r.output, r.error])))
    }
    await delay(40)
  }
}
const finished = (t: Task) => t.runs.length === 2 && t.runs[0].status === 'succeeded'

test('子任务两个并行分支逐级收齐，失败只回报一次，接续不变更身份或读取范围', async t => {
  const app = await launch()
  t.after(app.close)
  const root = await start(app, '交回独立件')
  const task = await until(app, finished)
  assert.equal(task.runs[0].resumedFrom, root)
  assert.equal(task.reviews.length, 8)
  assert.equal(task.reviews.filter(r => r.status === 'failed').length, 1)
  assert.ok(task.reviews.every(r => r.parentRunId && !r.autonomous && !r.supervision && !r.retryOf && !r.cwd))
  assert.equal(task.board.filter(b => b.text.includes('待汇合')).length, 0)
  assert.equal(task.board.filter(b => b.text.includes('分支完成')).length, 3)
  for (const planner of task.reviews.filter(r => r.nextStep)) {
    const next = task.reviews.filter(r => r.resumedFrom === planner.id)
    assert.equal(next.length, 1)
    assert.equal(next[0].parentRunId, planner.parentRunId)
    assert.equal(next[0].sessionId, planner.sessionId)
    assert.equal(next[0].agentId, planner.agentId)
    assert.equal(next[0].assignment, planner.assignment)
  }
  const requests = calls(app.dir)
  assert.equal(requests.length, 10)
  const leaf = task.reviews.find(r => r.assignment === '叶乙')!
  assert.equal((await app.request('/runs/' + leaf.id + '/artifact')).kind, 'snapshot')
  await assert.rejects(app.request('/tasks/2/accept', { runId: leaf.id }))
  assert.match(requests.find(r => r.input.includes('按计划继续：核对叶甲'))!.input, /"status":"failed"/)
  const reports = JSON.parse(requests.at(-1)!.input.match(/本轮回报：(.+)/)![1])
  assert.deepEqual(reports.map((r: { id: string }) => r.id).sort(), task.reviews.filter(r => r.parentRunId === root && r.resumedFrom).map(r => r.id).sort())
  for (const line of readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n')) {
    const request = JSON.parse(line)
    assert.doesNotMatch(line, /父项私有内容|范围外/)
    if (request.model !== 'lead') {
      assert.doesNotMatch(JSON.stringify(request.tools), /ask_human|manage_work|plan_work|task_dependencies|prepare_artifact|request_review|"developerId"|"participate"/)
    }
  }
  await assert.rejects(app.request('/tasks/2/children', { goal: '禁止第三层' }), /两层/)
})

test('同一成员连续两轮只交回最后一份，定向回信不送上级', async t => {
  const app = await launch()
  t.after(app.close)
  const root = await start(app, '两次汇合')
  const task = await until(app, finished)
  const branch = task.reviews.filter(r => r.assignment === '方向乙')
  assert.equal(branch.length, 3)
  assert.equal(new Set(branch.map(r => r.sessionId)).size, 1)
  assert.ok(branch.every(r => r.parentRunId === root))
  const inputs = calls(app.dir)
  const report = inputs.at(-1)!.input.match(/本轮回报：(.+)/)![1]
  for (const run of branch) assert.equal(report.includes(run.id), !run.nextStep)
  assert.match(inputs.find(r => r.input.includes('按计划继续：补查乙'))!.input, /只给乙的标记/)
  assert.doesNotMatch(JSON.stringify(inputs.at(-1)!.messages), /只给乙的标记/)
  assert.equal(task.consultations.length, 1)
  assert.equal(task.board.filter(b => b.text.includes('方向乙')).length, 1)
})

for (const action of ['停止', '接回', '转交再转回', '重启', '撤下甲分支']) test(`嵌套调查${action}：不重派，不提前唤醒`, async t => {
  const app = await launch()
  t.after(app.close)
  const root = await start(app, '等待叶子')
  const partial = await until(app, task => task.reviews.some(r => r.assignment === '慢速' && r.sessionId) &&
    task.reviews.some(r => r.assignment === '方向乙' && r.resumedFrom && r.status === 'succeeded') && calls(app.dir).some(c => c.input.endsWith('本轮分工：慢速')))
  assert.equal(partial.runs.length, 1)
  assert.equal(partial.reviews.filter(r => r.resumedFrom).length, 1)
  if (action === '撤下甲分支') {
    const branch = partial.reviews.find(r => r.assignment === '方向甲')!
    assert.equal((await app.request(`/runs/${branch.id}/stop`, {})).requested, true)
    const task = await until(app, finished)
    assert.equal(task.reviews.filter(r => r.status === 'stopped').length, 3)
    assert.equal(task.reviews.filter(r => r.resumedFrom).length, 1)
    assert.match(calls(app.dir).at(-1)!.input, /"status":"stopped"/)
    assert.equal(calls(app.dir).length, 8)
    return
  }
  if (action === '停止') assert.equal((await app.request(`/runs/${root}/stop`, {})).requested, true)
  if (action === '接回') await app.request('/tasks/2/team', { revision: partial.teamChanges.at(-1)!.id, ownerAgentId: null, participantIds: [] })
  if (action === '转交再转回') {
    const team = await app.request('/tasks/2/team', { revision: partial.teamChanges.at(-1)!.id, ownerAgentId: 3, participantIds: [] })
    await app.request('/tasks/2/team', { revision: team.teamChanges.at(-1).id, ownerAgentId: 1, participantIds: [] })
  }
  if (action === '重启') {
    const project = await app.request('/projects', { path: app.project })
    await app.request('/tasks/2/project', { projectId: project.id })
  } else await until(app, task => task.reviews.every(r => r.status !== 'running'))
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  if (action === '重启') {
    const task = await until(next, finished)
    assert.equal(task.reviews.filter(r => r.status === 'interrupted').length, 1)
    assert.ok([...task.runs, ...task.reviews].every(r => r.cwd === null && r.access === null))
    const rechecks = calls(app.dir).filter(c => c.input.includes('请按现行要求核对旧回报'))
    assert.equal(rechecks.length, 3)
    assert.match(rechecks[0].input, /interrupted/)
    for (const call of rechecks) assert.doesNotMatch(JSON.stringify(call.messages), /按计划继续：|本轮分工：/)
    assert.equal(calls(app.dir).length, 10)
  } else {
    const task = await until(next, () => true)
    assert.equal(task.runs.length, 1)
    assert.equal(task.runs[0].status, 'stopped')
    assert.equal(task.reviews.filter(r => r.status === 'stopped').length, 3)
    assert.equal(calls(app.dir).length, 7)
  }
})

function tree() {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY,parentRunId TEXT,resumedFrom TEXT,retryOf TEXT,sourceRunId TEXT,status TEXT DEFAULT 'succeeded',recovery TEXT);
    CREATE TABLE pending_rounds(id TEXT); CREATE TABLE mail(runId TEXT,status TEXT);
    CREATE TABLE run_actions(id INTEGER PRIMARY KEY,runId TEXT,label TEXT,fingerprint TEXT,external TEXT,state TEXT);
    INSERT INTO runs(id,parentRunId,resumedFrom) VALUES ('owner',NULL,NULL),('a','owner',NULL),('b','owner',NULL),
      ('leaf','a',NULL),('sub','leaf',NULL),('deep','sub',NULL),('return','owner','a');`)
  installActionReferences(db)
  return db
}

test('轮宽、深度、分支共享并发和总量均受限，保留回报名额，独立安排不占名额', () => {
  using db = tree()
  assert.throws(() => checkRound(db, 'owner', 9), /每轮/)
  assert.throws(() => checkRound(db, 'deep', 1), /深度/)
  assert.doesNotThrow(() => checkRound(db, 'sub', 1))
  db.exec(`INSERT INTO pending_rounds VALUES ('owner');
    INSERT INTO runs(id) VALUES ('separate');
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<55)
      INSERT INTO mail SELECT 'leaf',CASE WHEN i<=11 THEN 'queued' ELSE 'succeeded' END FROM n`)
  assert.throws(() => checkRound(db, 'return', 2), /并发/)
  db.exec(`UPDATE mail SET status='succeeded'`)
  assert.throws(() => checkRound(db, 'return', 1), /总量/)
  assert.doesNotThrow(() => checkRound(db, 'separate', 8))
  db.exec(`DELETE FROM mail WHERE rowid=1`)
  assert.doesNotThrow(() => checkRound(db, 'return', 1))
})

test('嵌套外部动作跨分支防重，但接续不读兄弟分支的回执', async () => {
  using db = tree()
  const action = { server: 'lab', tool: 'publish', connection: 'test' }
  actionJournal(db, 'deep').begin('本分支', 'first', action)()
  actionJournal(db, 'b').begin('另一分支', 'other', action)()
  const resumed = actionJournal(db, 'return')
  const note = await resumed.reconcile(async () => assert.fail('无需查证'))
  assert.match(note, /本分支/)
  assert.doesNotMatch(note, /另一分支/)
  assert.throws(() => actionJournal(db, 'b').begin('重复', 'first', action), /未重复/)
  assert.throws(() => resumed.begin('重复', 'other', action), /未重复/)
})
