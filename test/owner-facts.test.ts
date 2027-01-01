import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import type { Task } from '../src/model.ts'
import { ownerFacts } from '../src/owner-facts.ts'
import { progressOf } from '../src/progress.ts'
import { calls, launch } from './fixture.ts'
import { ownerRunId, readOwnerReplay, seedOwner } from './owner-fixture.ts'

async function board(t: TestContext, size: 'S' | 'empty') {
  const app = await launch()
  let db: DatabaseSync | undefined
  t.after(async () => {
    db?.close()
    await app.close()
    rmSync(app.dir, { recursive: true, force: true })
    rmSync(app.dir + '-samples', { recursive: true, force: true })
  })
  seedOwner(app.dir, size)
  db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: size === 'S' })
  return { app, db }
}

test('本级没有执行，按完整编号核对团队、本人和子任务内部执行', { timeout: 30000 }, async t => {
  const { app, db } = await board(t, 'S')
  const { cut, events } = readOwnerReplay()
  const expected = new Map(events.filter(e => e.kind === 'run').map(e => [ownerRunId(e.key), e]))
  const before: Task[] = await app.request('/tasks')
  const root = before.find(task => task.id === 7)!
  const child = before.find(task => task.id === 16)!
  assert.equal(progressOf(root).phase, '待推进')
  assert.equal(root.runs.length, 0)
  assert.equal(child.internal?.length, 79)
  db.exec('BEGIN')
  const group = ownerFacts(db, 7, cut)
  const line = ownerFacts(db, 16, cut)
  assert.throws(() => ownerFacts(db, 999, cut))
  assert.equal(db.isTransaction, true)
  db.exec('COMMIT')
  assert.equal(group.ownerAgentId, 1)
  assert.equal(group.createdAt, '2026-12-31T07:43:29.095Z')
  assert.deepEqual(group.tasks.map(task => task.id), [7, 8, 9, 10, 11, 12, 13, 14, 15, 16])
  assert.deepEqual(group.counts, { total: 993, selfSuccess: 504,
    byStatus: { succeeded: 987, failed: 5, stopped: 1, interrupted: 0, running: 0 } })
  assert.equal(group.runs.filter(r => r.taskId === 7).length, 0)
  assert.equal(group.runs.filter(r => r.taskId <= 13 && r.agentId === 1 && r.status === 'succeeded').length, 492)
  assert.equal(group.runs.filter(r => r.mode === 'direct').length, 914)
  assert.equal(group.runs.filter(r => r.mode === 'history').length, 68)
  assert.equal(group.runs.filter(r => r.mode === 'internal').length, 11)
  for (const r of group.runs) {
    const e = expected.get(r.runId)
    assert.ok(e)
    assert.deepEqual([r.taskId, r.sourceTaskId, r.mode, r.agentId, r.status, r.endedAt],
      [e.task, e.source, e.mode, e.actor, e.value, new Date(e.t).toISOString()])
    assert.equal(r.timeIssue, 'start-unverified')
    assert.equal(r.delegatedByAgentId, null)
    expected.delete(r.runId)
  }
  assert.equal(expected.size, 0)
  assert.deepEqual(line.tasks.map(task => task.id), [16])
  assert.equal(line.counts.selfSuccess, 5)
  assert.deepEqual(line.runs, group.runs.filter(r => r.taskId === 16))
  assert.deepEqual(line.runs.map(r => r.runId).sort(), child.internal!.map(r => r.runId).sort())
  assert.deepEqual(line.runs.filter(r => r.mode === 'internal' && r.status === 'failed').map(r => r.internalSeq).sort(), [6, 8])
  assert.equal(ownerFacts(db, 16, Date.parse('2027-01-01T01:30:47.999Z')).ownerAgentId, null)
  assert.deepEqual(await app.request('/tasks'), before)
  assert.deepEqual(calls(app.dir), [])
})

test('归入只移动指定执行，转交不改署名，分派只认原分工', { timeout: 30000 }, async t => {
  const { db } = await board(t, 'empty')
  const cut = Date.parse('2027-01-01T00:00:00.000Z')
  assert.equal(ownerFacts(db, 7, cut).counts.total, 0)
  assert.throws(() => ownerFacts(db, 7, 0))
  assert.equal(db.isTransaction, false)
  db.exec('BEGIN')
  db.exec(`INSERT INTO agents(id,name,role,provider,model) VALUES(2,'成员2','复核','lab','scout');
    UPDATE tasks SET cycle=3 WHERE id=7;
    INSERT INTO tasks(id,goal,creator,owner,createdAt,parentTaskId,projectId,cycle)
      SELECT 8,'子任务',creator,owner,createdAt,7,1,1 FROM tasks WHERE id=7 UNION ALL
      SELECT 9,goal,creator,owner,createdAt,NULL,1,0 FROM tasks WHERE id=7 UNION ALL
      SELECT 10,'旧来源',creator,owner,createdAt,7,1,0 FROM tasks WHERE id=7;
    INSERT INTO board(id,taskId,author,kind,text,createdAt) SELECT 1,id,'我','decision','改目标',createdAt FROM tasks WHERE id=7;
    INSERT INTO requirement_changes VALUES(1,'7:0','现行目标');
    INSERT INTO runs(id,taskId,requestId,agentId,executor,status,startedAt,endedAt,cycle)
      VALUES('same-prefix-a',7,'a',2,'原署名','succeeded','2026-12-31T23:59:00.000Z','2026-12-31T23:59:30.000Z',2),
        ('same-prefix-b',7,'b',1,'成员1','failed','2026-12-31T23:59:00.000Z','2026-12-31T23:59:30.000Z',2),
        ('retry',7,'c',1,'成员1','succeeded','2026-12-31T23:59:31.000Z','2027-01-01T00:00:01.000Z',2),
        ('review',7,'d',1,'成员1','stopped','2026-12-31T23:59:32.000Z','2026-12-31T23:59:33.000Z',2),
        ('old',10,'e',1,'成员1','succeeded','2026-12-31T23:59:33.000Z','2026-12-31T23:59:34.000Z',0),
        ('other',9,'f',1,'成员1','succeeded','2026-12-31T23:59:33.000Z','2026-12-31T23:59:34.000Z',0),
        ('missing',8,'g',NULL,'成员1','interrupted','2026-12-31T23:59:33.000Z',NULL,1),
        ('future',8,'h',1,'成员1','running','2027-01-01T00:00:01.000Z',NULL,1);
    UPDATE runs SET parentRunId='same-prefix-a',assignment='调查' WHERE id='same-prefix-b';
    UPDATE runs SET parentRunId='same-prefix-a',sourceRunId='same-prefix-a' WHERE id='review';
    UPDATE runs SET retryOf='same-prefix-b' WHERE id='retry';`)
  assert.equal(ownerFacts(db, 8, cut).runs.length, 1)
  const before = ownerFacts(db, 7, cut)
  assert.equal(before.runs.find(r => r.runId === 'old')?.mode, 'direct')
  db.exec(`INSERT INTO internal_history(sourceId,target,runId) VALUES(10,8,'old')`)
  const after = ownerFacts(db, 7, cut)
  assert.equal(after.goal, '现行目标')
  assert.equal(after.cycle, 3)
  assert.equal(after.tasks.find(task => task.id === 8)?.cycle, 1)
  assert.deepEqual(after.counts, before.counts)
  assert.deepEqual(after.counts, { total: 6, selfSuccess: 1,
    byStatus: { succeeded: 2, failed: 1, stopped: 1, interrupted: 1, running: 1 } })
  assert.deepEqual(after.runs.map(r => r.runId), ['same-prefix-a', 'same-prefix-b', 'retry', 'review', 'missing', 'old'])
  const [parent, branch, retry, review, missing, old] = after.runs
  assert.equal(parent.executor, '原署名')
  assert.equal(branch.delegatedByAgentId, 2)
  assert.equal(review.delegatedByAgentId, null)
  assert.equal(retry.retryOf, branch.runId)
  assert.equal(retry.endedAt, null)
  assert.equal(missing.timeIssue, 'end-missing')
  assert.deepEqual([old.mode, old.taskId, old.sourceTaskId, old.cycle], ['history', 8, 10, 0])
  db.exec(`UPDATE tasks SET parentTaskId=NULL WHERE id=10;
    INSERT INTO team_changes(taskId,kind,agentId,name,note,createdAt) VALUES
      (7,'transfer',2,'成员2','','2027-01-01T00:00:01.000Z'), (7,'transfer',1,'成员1','','2027-01-01T00:00:02.000Z')`)
  assert.deepEqual(ownerFacts(db, 8, cut).runs, [missing, old])
  assert.deepEqual(ownerFacts(db, 7, cut).runs, after.runs)
  const next = ownerFacts(db, 7, cut + 1000)
  assert.equal(next.ownerAgentId, 2)
  assert.equal(next.counts.selfSuccess, 1)
  assert.equal(next.counts.total, 7)
  const back = ownerFacts(db, 7, cut + 2000)
  assert.equal(back.ownerAgentId, 1)
  assert.notEqual(back.transferId, after.transferId)
  assert.equal(back.counts.selfSuccess, 2)
  db.exec('ROLLBACK')
})
