import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { SessionManager, type ExtensionToolContext } from '@earendil-works/pi-coding-agent'
import type { Static } from 'typebox'
import { coordination } from '../src/coordination.ts'
import { requirements } from '../src/requirements.ts'
import { workReader, type WorkContext } from '../src/run-context.ts'
import { taskTeam } from '../src/team.ts'
import { workPlans } from '../src/work-plan.ts'

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE projects(id INTEGER PRIMARY KEY,path TEXT);
    CREATE TABLE run_sources(runId,id,path);
    CREATE TABLE agents(id INTEGER PRIMARY KEY,name TEXT,role TEXT,provider TEXT,model TEXT);
    CREATE TABLE tasks(id INTEGER PRIMARY KEY,projectId INTEGER,parentTaskId INTEGER,goal TEXT,criteria TEXT,
      workRevision INTEGER NOT NULL DEFAULT 0,closedAt TEXT);
    CREATE TABLE runs(id TEXT PRIMARY KEY,taskId INTEGER,workRevision INTEGER NOT NULL DEFAULT 0,executor TEXT DEFAULT '甲',parentRunId TEXT,
      assignment TEXT,output TEXT,status TEXT DEFAULT 'succeeded',revision TEXT,startedAt TEXT,sessionId TEXT,cwd TEXT,
      sourceRunId TEXT,replyTo INTEGER,question TEXT,error TEXT,rejectedAt TEXT);
    CREATE VIEW deliveries AS SELECT * FROM runs WHERE id IN ('owner','child','other','manual','old');
    INSERT INTO projects VALUES (1,'a'),(2,'b');
    INSERT INTO agents VALUES (1,'甲','调查','lab','scout');
    INSERT INTO tasks(id,projectId,parentTaskId,goal,criteria) VALUES
      (1,1,NULL,'总目标','不可上线'),(2,1,1,'子任务','核实'),(3,1,NULL,'另一项','隔离'),(4,1,1,'未列入计划','隔离');
    UPDATE tasks SET workRevision=1 WHERE id=2;
    INSERT INTO runs(id,taskId,output) VALUES ('owner',1,'非调查'),('other',3,'外部报告'),('manual',4,'其他交付');
    INSERT INTO runs(id,taskId,workRevision,output) VALUES ('old',2,0,'旧修订'),('child',2,1,'短报告');
    INSERT INTO runs(id,taskId,workRevision,parentRunId,assignment,output) VALUES
      ('survey',1,0,'owner','核对','短调查'),('foreign',3,0,'other','范围外','不共享'),('review',2,1,'child','复核','不共享');`)
  const teams = taskTeam(db)
  const needs = requirements(db)
  teams.update(1, { ownerAgentId: 1, participantIds: [], revision: 0 })
  needs.share(1, 2, ['1:1'])
  needs.received('child', needs.read(2))
  const unused = (): never => { throw Error('unexpected write') }
  const work = workPlans(db, { dir: '', teams, requirements: needs, commit: write => write([]), create: unused, inheritCrew: unused,
    stop: unused, transfer: unused, withdrawFor: unused, start: unused }).owner(1, 'owner', 1, 1, [1])
  db.exec(`INSERT INTO work_plans(sourceId,taskId,planKey,brief,projectId,sourceTransfer,runId)
    VALUES (1,2,'one','{}',1,1,'child'),(1,3,'related','{}',1,1,'other')`)
  const { tools } = coordination(db, 'owner', teams.member(1), null, new AbortController().signal, {
    taskId: 1, work, mode: 'owner', items: [], questions: new Map(), consultants: [], board: unused, consult: unused,
  }, unused as never)
  const tool = tools.find(tool => tool.name === 'read_plan')!
  async function read(input: object = {}) {
    const { content } = await tool.execute('read', input, undefined, undefined, {} as ExtensionToolContext)
    assert.equal(content[0].type, 'text')
    return JSON.parse(content[0].text)
  }
  return { db, work, read }
}

test('read_plan 保留短报告、每份交付的要求收据和调查原文', async t => {
  const { read } = fixture(t)
  const { plans, investigations, requirements } = await read()
  assert.equal(requirements[1].text, '不可上线')
  assert.equal(investigations[0].assignment, '核对')
  assert.equal(investigations[0].output, '短调查')
  assert.equal(plans[0].deliveries.length, 1)
  assert.equal(plans[0].deliveries[0].output, '短报告')
  assert.equal(plans[0].deliveries[0].checks[0].received, true)
  assert.deepEqual(plans[1].deliveries, [])
})

test('read_plan 对多份长报告共享预览预算，按编号连续取回原文，仍能引用末页提升调查', async t => {
  const { db, read, work } = fixture(t)
  const report = '查🔬证'.repeat(4000) + '结尾证据'
  const assignment = '任务'.repeat(3000)
  db.prepare(`UPDATE runs SET output=?,assignment=? WHERE id IN ('survey','child')`).run(report, assignment)
  const insert = db.prepare(`INSERT INTO runs(id,taskId,parentRunId,output) VALUES (?,1,'owner',?)`)
  for (let i = 0; i < 60; i++) insert.run('prior' + i, report)
  const conditions = Array.from({ length: 100 }, (_, i) => `第 ${i} 项要求`)
  db.prepare('UPDATE tasks SET criteria=? WHERE id=1').run(conditions.join('\n'))
  const summary = await read()
  assert.deepEqual(summary.requirements.map((r: { text: string }) => r.text), ['总目标', ...conditions])
  assert.equal(summary.investigations.length, 61)
  const excerpts = [...summary.investigations, ...summary.plans[0].deliveries].map(row =>
    (row.assignmentPreview ?? row.assignment ?? '') + (row.outputPreview ?? row.output))
  assert.ok(excerpts.every(text => text.length > 0))
  assert.ok(Array.from(excerpts.join('')).length <= 12000)
  assert.doesNotMatch(JSON.stringify(summary), /结尾证据/)
  assert.equal(summary.investigations.at(-1).assignmentLength, Array.from(assignment).length)
  assert.equal(summary.plans[0].deliveries[0].outputLength, Array.from(report).length)
  assert.equal(summary.plans[0].deliveries[0].checks[0].text, conditions[0])
  for (const [runId, field, expected] of [['survey', 'output', report], ['survey', 'assignment', assignment], ['child', 'output', report]]) {
    let text = ''
    let offset = 0
    for (;;) {
      const page = await read({ runId, field, offset })
      assert.equal(page.id, runId)
      assert.equal(page.plans, undefined)
      assert.ok(page.text.length > 0 && page.text.length < expected.length)
      assert.ok(page.text.isWellFormed())
      text += page.text
      if (page.nextOffset === undefined) break
      assert.ok(page.nextOffset > offset)
      offset = page.nextOffset
    }
    assert.equal(text, expected)
  }
  assert.ok(work.plan({ key: 'more', ownerAgentId: 1, goal: '继续', criteria: '检查', requirementKeys: [],
    promotion: { runId: 'survey', quote: '结尾证据' } }).planId)
})

test('read_plan 原文只来自当前清单，不能越过项目、父子关系、工作修订或负责人变更', async t => {
  const { db, read } = fixture(t)
  for (const runId of ['owner', 'other', 'manual', 'foreign', 'review', 'old', 'missing']) await assert.rejects(read({ runId }))
  await assert.rejects(read({ runId: 'child', field: 'assignment' }))
  await assert.rejects(read({ runId: 'survey', offset: -1 }))
  await assert.rejects(read({ runId: 'survey', offset: 50 }))
  db.exec(`UPDATE work_plans SET promotedRun='survey' WHERE taskId=2`)
  assert.equal((await read()).investigations[0].promotedTo, 2)
  assert.equal((await read({ runId: 'child' })).text, '短报告')
  db.exec('UPDATE tasks SET parentTaskId=NULL WHERE id=2')
  await assert.rejects(read({ runId: 'child' }))
  db.exec('UPDATE tasks SET parentTaskId=1,projectId=2 WHERE id=2')
  assert.equal((await read()).investigations[0].promotedTo, null)
  await assert.rejects(read({ runId: 'child' }))
  taskTeam(db).update(1, { ownerAgentId: null, participantIds: [], revision: 1 })
  await assert.rejects(read({ runId: 'survey' }))
})

test('read_board 只确认实际返回的整条发言，按游标查旧页，执行详情不越出分支', async t => {
  const { db } = fixture(t)
  const board = Array.from({ length: 45 }, (_, i) => ({ id: i + 1, taskId: 1, author: '甲', kind: 'note' as const,
    text: `发言#${i + 1}。`, agentId: 1, runId: null, createdAt: '', answer: null, answeredAt: null, continuationId: null }))
  const work: WorkContext = { board: () => board, brief: '', requirements: '', team: '', handovers: '', materials: '', priorRequest: '' }
  const tool = workReader(db, 'owner', work)
  const sessionManager = SessionManager.inMemory()
  const ctx = { sessionManager } as unknown as ExtensionToolContext
  async function read(input: Static<typeof tool.parameters>) {
    const { content, details } = await tool.execute('read', input, undefined, undefined, ctx)
    assert.equal(content[0].type, 'text')
    return { text: content[0].text, changes: details.changes }
  }
  const latest = await read({})
  assert.doesNotMatch(latest.text, /发言#1。/)
  assert.equal(latest.changes['board:1'], undefined)
  const beforeId = Number(latest.text.match(/beforeId=(\d+)/)?.[1])
  const older = await read({ beforeId })
  assert.match(older.text, /发言#1。/)
  assert.ok(older.changes['board:1'])
  assert.deepEqual(Object.keys((await read({ entryId: 2 })).changes), ['board:2'])
  for (let i = 0; i < 50; i++) {
    db.prepare('INSERT INTO runs(id,taskId,output) VALUES (?,1,?)').run(`run${i}`, `交付${i}`)
    sessionManager.appendCustomEntry('switchboard.run', `run${i}`)
  }
  sessionManager.appendCustomEntry('switchboard.run', 'other')
  assert.doesNotMatch((await read({ section: 'history', runId: 'other' })).text, /外部报告/)
  const history = JSON.parse((await read({ section: 'history' })).text)
  assert.doesNotMatch(JSON.stringify(history), /other/)
  assert.equal(history.records.at(-1).id, 'owner')
  assert.match((await read({ section: 'history', beforeRunId: history.beforeRunId })).text, /"run0"/)
  assert.match((await read({ section: 'history', runId: 'run0' })).text, /交付0/)
  assert.doesNotMatch((await read({ section: 'history', runId: 'survey' })).text, /短调查/)
})
