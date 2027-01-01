import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import express from 'express'
import { mountBoard } from '../src/board.ts'
import { ownerFacts } from '../src/owner-facts.ts'
import { ownerOutcomes } from '../src/owner-outcomes.ts'
import { progressOf } from '../src/progress.ts'
import { calls, launch } from './fixture.ts'
import { historicalDeliveries } from './historical-deliveries.ts'
import { choices } from './delivery-fixture.ts'
import { changeResource } from '../src/project-resources.ts'
import { bindRun } from './project-resource-fixture.ts'
import { seedOwner } from './owner-fixture.ts'

function read(db: DatabaseSync, id: number, at = Date.now()) {
  return ownerOutcomes(db, ownerFacts(db, id, at), at)
}

async function isolated(t: TestContext) {
  const app = await launch()
  await app.close()
  seedOwner(app.dir, 'empty')
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => {
    db.close()
    rmSync(app.dir, { recursive: true, force: true })
    rmSync(app.dir + '-samples', { recursive: true, force: true })
  })
  changeResource(db, 1, { path: app.project })
  db.exec(`INSERT INTO tasks(id,goal,creator,owner,createdAt,projectId,parentTaskId)
    SELECT 8,'软件','我','我',createdAt,1,7 FROM tasks WHERE id=7 UNION ALL
    SELECT 9,'验证','我','我',createdAt,1,7 FROM tasks WHERE id=7 UNION ALL
    SELECT 10,'无关','我','我',createdAt,1,NULL FROM tasks WHERE id=7`)
  return db
}

test('按交付编号区分最新、采用、验收；验收后重开保留历史而不沿用选择', { timeout: 20000 }, async t => {
  const app = await launch()
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(async () => {
    db.close()
    await app.close()
    rmSync(app.dir, { recursive: true, force: true })
    rmSync(app.dir + '-samples', { recursive: true, force: true })
  })
  const { adopted, latest, accepted, reviewId } = await choices(app)
  const [child, parent] = await app.request('/tasks')
  db.exec('BEGIN')
  const result = read(db, 1)
  assert.equal(db.isTransaction, true)
  db.exec('ROLLBACK')
  assert.equal(result.phase, progressOf(parent).phase)
  assert.equal(read(db, 2).phase, progressOf(child).phase)
  assert.equal(result.deliveries.length, 4)
  assert.ok(result.deliveries.every(d => d.hasEvidence))
  assert.equal(result.deliveries[0].runId, latest)
  assert.deepEqual(result.adoptions.map(r => [r.reviewId, r.childTaskId, r.runId, r.status, r.actor]), [[reviewId, 2, adopted, 'part', '我']])
  assert.deepEqual(result.acceptances.map(r => [r.runId, r.status]), [[accepted, 'accepted']])
  assert.doesNotMatch(JSON.stringify(result), /复核旧模板|父任务内部记录|初稿|最后交回/)
  const receipt = await app.request('/tasks/2/after-accept', { action: 'reopen', requestId: 'reopen', acceptanceId: child.acceptances[0].id })
  const [opened] = await app.request('/tasks')
  assert.equal(opened.workRevision, receipt.entryId)
  assert.equal(opened.startingRunId, accepted)
  assert.equal(opened.closedAt, null)
  assert.equal(opened.cycle, child.cycle)
  const reopened = read(db, 1)
  assert.deepEqual(reopened.adoptions, [])
  assert.equal(read(db, 2).phase, '进行中')
  assert.deepEqual(reopened.acceptances.map(r => [r.runId, r.status]), [[accepted, 'historical']])
  assert.ok(reopened.deliveries.every(r => !r.currentCycle))
  assert.deepEqual(reopened.next, [])
  const acceptedAt = Date.parse(child.acceptances[0].acceptedAt)
  assert.deepEqual(read(db, 1, acceptedAt).adoptions, result.adoptions)
  assert.deepEqual(calls(app.dir), [])
})

const at = '2027-01-01T00:00:00.000Z'
const cut = Date.parse(at)

test('旧库补装问题索引不接管事务，交付按执行编号查提交事实，不读取报告列', async t => {
  const db = await isolated(t)
  db.exec(`DROP INDEX board_question_run;
    INSERT INTO runs(id,taskId,requestId,executor,agentId,startedAt,endedAt,status,output) VALUES
      ('v',8,'v','甲',1,'${at}','${at}','succeeded','报告'),('q',8,'q','甲',1,'${at}','${at}','succeeded','问题');
    INSERT INTO board(taskId,kind,author,runId,text,createdAt) VALUES(8,'question','甲','q','问题','${at}')`)
  historicalDeliveries(db, ['v'])
  const version = db.prepare('PRAGMA user_version').get()
  const before = read(db, 7, cut)
  assert.deepEqual(before.deliveries.map(r => [r.runId, r.hasEvidence]), [['v', true]])
  db.exec('BEGIN')
  mountBoard(express(), db)
  assert.equal(db.isTransaction, true)
  db.exec('ROLLBACK')
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='board_question_run'").get(), undefined)
  mountBoard(express(), db)
  mountBoard(express(), db)
  assert.deepEqual(db.prepare('PRAGMA user_version').get(), version)
  const root = db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='runs'").get()!.rootpage
  const output = db.prepare("SELECT cid FROM pragma_table_info('runs') WHERE name='output'").get()!.cid
  const prepare = db.prepare.bind(db)
  const statements = new Set<string>()
  t.mock.method(db, 'prepare', (sql: string) => { statements.add(sql); return prepare(sql) })
  for (const length of [1024, 1024 * 1024]) {
    prepare('UPDATE runs SET output=?').run('x'.repeat(length))
    assert.deepEqual(read(db, 7, cut), before)
  }
  const plans = []
  for (const sql of statements) {
    plans.push(...prepare('EXPLAIN QUERY PLAN ' + sql).all().map(r => String(r.detail)))
    const code = prepare('EXPLAIN ' + sql).all()
    const runs = code.filter(r => r.opcode === 'OpenRead' && r.p2 === root).map(r => r.p1)
    // OPFLAG_BYTELENARG lets octet_length use the serial type in the record header.
    for (const op of code.filter(r => r.opcode === 'Column' && runs.includes(r.p1) && r.p2 === output)) {
      assert.equal(op.p5, 0xc0)
    }
  }
  const questionPlan = prepare("EXPLAIN QUERY PLAN SELECT 1 FROM board WHERE runId=? AND kind='question'").all('q')
  assert.ok(questionPlan.some(row => /SEARCH board USING .*board_question_run.*runId=/.test(String(row.detail))))
  assert.ok(plans.some(line => /SEARCH .*delivery_submissions.*runId=/.test(line)))
  assert.ok(!plans.some(line => /SCAN board\b/.test(line)))
})

test('父子修订独立，两版代码只采用旧版，上线不等于验收，要求改变后原选择失效', async t => {
  const db = await isolated(t)
  db.exec(`UPDATE tasks SET cycle=2,workRevision=17 WHERE id=7;
    INSERT INTO runs(id,taskId,requestId,executor,agentId,startedAt,endedAt,status,revision,cwd,access)
      SELECT 'old',8,'a','原开发',1,'${at}','${at}','succeeded','tree-a',path,'develop' FROM project_resources UNION ALL
      SELECT 'new',8,'b','新开发',1,'${at}','${at}','succeeded','tree-b',path,'develop' FROM project_resources UNION ALL
      SELECT 'elsewhere',10,'c','旁支',1,'${at}','${at}','succeeded','tree-c',path,'develop' FROM project_resources;
    INSERT INTO child_reviews(parentTaskId,cycle,workRevision,childTaskId,childCycle,childRevision,runId,revision,requirementId,requirement,
      decision,content,purpose,evidence,paths,reviewer,createdAt) VALUES
      (7,2,17,8,0,0,'old','tree-a','7:0@0','目标','full','依据','用途','证据','["/private"]','原负责人','${at}');
    INSERT INTO releases(id,requestId,runId,revision,status,message,updatedAt) VALUES
      ('r1','send','new','tree-b','succeeded','原始消息','${at}');
    INSERT INTO service_switches(releaseId,version,switchedAt,active) VALUES('r1','service-b','${at}',1)`)
  const versions = ['old', 'new', 'elsewhere']
  for (const id of versions) bindRun(db, id, 1)
  historicalDeliveries(db, versions)
  const result = read(db, 7, cut)
  assert.deepEqual(result.deliveries.map(d => [d.runId, d.actor, d.revision]), [['new','新开发','tree-b'],['old','原开发','tree-a']])
  assert.deepEqual(result.adoptions.map(a => [a.cycle, a.childCycle, a.actor, a.revision]), [[2,0,'原负责人','tree-a']])
  assert.deepEqual(result.releases.map(r => [r.runId, r.status, r.serviceVersion]), [['new','succeeded','service-b']])
  assert.deepEqual(result.acceptances, [])
  assert.doesNotMatch(JSON.stringify(result), /旁支|原始消息|private|证据/)
  db.exec(`INSERT INTO board(id,taskId,author,kind,text,createdAt) VALUES(1,7,'我','decision','修订','2027-01-01T00:00:01.000Z');
    INSERT INTO requirement_changes VALUES(1,'7:0','新目标')`)
  assert.deepEqual(read(db, 7, cut + 1000).adoptions, [])
  assert.deepEqual(read(db, 7, cut), result)
})

test('局部失败、待答复、条件接续和重试各自解除，不影响其他执行或泄露正文', async t => {
  const db = await isolated(t)
  db.exec(`INSERT INTO runs(id,taskId,requestId,executor,agentId,startedAt,endedAt,status,error) VALUES
    ('a',8,'a','甲',1,'${at}','${at}','failed','原始错误'),('b',9,'b','乙',1,'${at}',NULL,'running',NULL),
    ('q',7,'q','负责人',1,'${at}','${at}','succeeded',NULL);
    INSERT INTO board(id,taskId,kind,author,runId,text,createdAt) VALUES(2,7,'question','负责人','q','私聊问题','${at}');
    INSERT INTO supervised_runs(runId,batch,attempt,state,detail) VALUES('a','a',0,'blocked','原始错误');
    INSERT INTO task_dependencies(organizer,requestId,plan) VALUES(7,'dep',
      '{"target":9,"agentId":1,"action":"/private/file","createdAt":"${at}","inputs":[{"kind":"version","source":8}]}')`)
  const before = read(db, 7, cut)
  assert.equal(before.phase, '待答复')
  assert.deepEqual(before.deliveries, [])
  assert.deepEqual(before.waiting.map(w => w.taskId), [7,8,9])
  assert.deepEqual(before.next.map(n => n.taskId), [9])
  assert.match(before.waiting[2].text, /#8 代码版本/)
  assert.doesNotMatch(JSON.stringify(before), /原始错误|私聊问题|private/)
  assert.equal(read(db, 8, cut).phase, '需跟进')
  assert.equal(read(db, 9, cut).phase, '进行中')
  db.exec(`UPDATE board SET answer='私聊答复',answeredAt='${at}' WHERE id=2;
    UPDATE supervised_runs SET state='retry';
    UPDATE task_dependencies SET plan=json_set(plan,'$.withdrawn',json_object('at','${at}'))`)
  const retry = read(db, 7, cut)
  assert.equal(retry.phase, '可继续')
  assert.deepEqual(retry.waiting.map(w => w.taskId), [8])
  assert.deepEqual(retry.next.map(n => n.taskId), [8])
  assert.match(retry.next[0].text, /重试/)
  db.exec(`UPDATE supervised_runs SET state='resumed';
    INSERT INTO runs(id,taskId,requestId,executor,agentId,startedAt,endedAt,status,retryOf)
      VALUES('again',8,'again','甲',1,'${at}','${at}','succeeded','a')`)
  historicalDeliveries(db, ['again'])
  const recovered = read(db, 7, cut)
  assert.deepEqual(recovered.waiting, [])
  assert.deepEqual(recovered.next, [])
  assert.deepEqual(recovered.deliveries.map(d => [d.runId, d.hasEvidence]), [['again', false]])
  db.exec(`INSERT INTO artifacts(runId,taskId,cycle,author,manifest,digest) VALUES('again',8,0,'甲','私有正文','摘要')`)
  assert.equal(read(db, 8, cut).deliveries[0].hasEvidence, true)
  assert.equal(read(db, 8, cut).phase, '已交回')
  assert.deepEqual(read(db, 9, cut).deliveries, [])
})
