import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { bindRunMethod, installRunMethods, runMethod } from '../src/team-rounds.ts'
import type { Task } from '../src/model.ts'
import { calls, prepare, serve, temporaryRoot, waitRun } from './fixture.ts'
import { simulator } from './provider.ts'

const crash = new URL('./continuation-crash.mjs', import.meta.url)

test('只给原委托标记显式调用，独立接手和父分支重启仍用同一修订，新委派不继承', t => {
  const dir = temporaryRoot('team-method-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'board.sqlite')
  const db = new DatabaseSync(file)
  const choice = { name: 'sample', revision: 'a'.repeat(64) }
  const original = { choice, originRunId: 'owner', invoke: true, worker: false }
  try {
    db.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY, taskId DEFAULT 1, agentId DEFAULT 1, workRevision DEFAULT 1,
      ownerChangeId DEFAULT 1, status DEFAULT 'running', promptDeliveryState DEFAULT 'unsent', sessionId,
      parentRunId, assignment, resumedFrom, retryOf, replyTo, sessionFrom, sourceRunId);
      CREATE TABLE board(id PRIMARY KEY, taskId, kind, runId);
      INSERT INTO runs(id) VALUES ('owner')`)
    installRunMethods(db)
    bindRunMethod(db, 'owner', choice)
    bindRunMethod(db, 'owner', choice)
    assert.deepEqual(runMethod(db, 'owner'), original)
    assert.throws(() => bindRunMethod(db, 'owner', { ...choice, revision: 'b'.repeat(64) }), /方法/)
    db.exec(`INSERT INTO runs(id,agentId,parentRunId,assignment,resumedFrom) VALUES
      ('child',2,'owner','检查输入',NULL), ('nested',3,'child','核对反例',NULL),
      ('child-return',2,'owner','检查输入','child'), ('return',1,NULL,NULL,'owner');
      INSERT INTO board VALUES (7,1,'question','return');
      INSERT INTO runs(id,replyTo) VALUES ('answer',7);
      INSERT INTO runs(id,retryOf,ownerChangeId) VALUES ('retry','answer',1), ('transfer-back','answer',3);
      INSERT INTO runs(id,sessionFrom,sourceRunId) VALUES ('fresh','owner','owner')`)
    assert.throws(() => bindRunMethod(db, 'child', choice), /方法/)
  } finally { db.close() }
  const reopened = new DatabaseSync(file)
  try {
    installRunMethods(reopened)
    for (const id of ['child', 'nested']) assert.deepEqual(runMethod(reopened, id), { ...original, invoke: false, worker: true })
    for (const id of ['child-return', 'return', 'answer', 'retry']) assert.deepEqual(runMethod(reopened, id), { ...original, invoke: false })
    for (const id of ['fresh', 'transfer-back']) assert.equal(runMethod(reopened, id), undefined)
  } finally { reopened.close() }
})

test('单工位：父安排和子回报分别落库后退出，原分支只收到一次署名、分歧及实际版本', { timeout: 55000 }, async t => {
  const dir = temporaryRoot('team-handoff-')
  const lab = await simulator(dir)
  t.after(lab.close)
  async function boot(condition?: string) {
    if (condition) writeFileSync(join(dir, 'crash-at'), JSON.stringify({ when: 'after', condition }))
    const preload = new URL('data:text/javascript,process.env.SWITCHBOARD_SLOTS="1";' + (condition ? `import "${crash.href}"` : ''))
    const server = await serve(dir, lab.agentDir, true, false, undefined, preload)
    return { ...server, project: lab.project, second: lab.second }
  }
  let app = await boot("SELECT 1 FROM continuations WHERE kind='branch' AND state='ready'")
  let closed = false
  t.after(async () => {
    if (!closed) await app.close()
    for (const path of [dir, dir + '-samples']) rmSync(path, { recursive: true, force: true })
  })
  async function restart(condition?: string) {
    await t.waitFor(() => assert.rejects(app.request('/desk')), { timeout: 15000 })
    closed = true
    await assert.rejects(app.close(), process.platform === 'win32' ? /服务异常退出 1$/ : /SIGKILL/)
    if (process.platform === 'win32') assert.equal(readFileSync(join(dir, 'crashed-after'), 'utf8'), readFileSync(join(dir, 'crash-at'), 'utf8'))
    assert.deepEqual(calls(dir).map(c => c.model), condition ? ['lead'] : ['lead', 'scout', 'scout'])
    if (condition) writeFileSync(join(app.second, 'later.txt'), '安排后宿主才有的文件')
    app = await boot(condition)
    closed = false
  }
  const { agentId, projectId } = await prepare(app, app.second, 'lead')
  for (const name of ['开发者', '核对者']) await app.request('/agents', { name, role: '协作', provider: 'lab', model: 'scout' })
  const investment = { account: 'inventory', reason: '仅做独立试验', urgency: 'commitment' }
  await app.request('/tasks', { goal: '原样交回开发分工', criteria: '先不上线', projectId, investment })
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const { id } = await app.request('/tasks/1/runs', { agentId, transferId: team.teamChanges[0].id, requestId: 'start' })
  await restart("SELECT 1 WHERE (SELECT count(*) FROM runs WHERE parentRunId IS NOT NULL AND status='succeeded')=2")
  await restart()
  const [resuming]: Task[] = await app.request('/tasks')
  const next = await waitRun(app, resuming.runs[0].id, r => r.status === 'succeeded')
  assert.equal(next.resumedFrom, id)
  await app.close()
  app = await boot()
  const tasks: Task[] = await app.request('/tasks')
  assert.equal(tasks.length, 1)
  const [task] = tasks
  assert.deepEqual(task.participantIds, [])
  assert.equal(task.ownerAgentId, agentId)
  assert.deepEqual(task.runs.map(r => r.id), [next.id, id])
  const origin = task.runs[1]
  assert.ok(origin.sessionId && origin.inputTree)
  assert.equal(next.sessionId, origin.sessionId)
  assert.equal(next.sessionFrom, id)
  assert.equal(task.reviews.length, 2)
  assert.equal(new Set([origin, ...task.reviews].map(r => r.sessionId)).size, 3)
  for (const run of [...task.reviews, ...task.runs]) assert.deepEqual(run.investment, investment)
  const developer = task.reviews.find(r => r.access === 'develop')!
  assert.ok(developer.revision)
  assert.equal(next.inputTree, developer.revision)
  assert.equal(next.output.trim(), 'developer')
  assert.equal(existsSync(join(app.second, 'result')), false)
  const ledger = calls(dir)
  assert.deepEqual(ledger.map(c => c.model), ['lead', 'scout', 'scout', 'lead'])
  for (const child of ledger.slice(1, 3)) {
    assert.match(child.input, /先不上线/)
    assert.ok(child.input.includes('接续版本：' + origin.inputTree))
  }
  const guidance = JSON.stringify(ledger[0].messages)
  assert.ok(!guidance.includes('先用 post_board 公布计划'))
  assert.ok(!guidance.includes('普通检查用 dispatch_team'))
  assert.ok(guidance.includes('局部并行') && guidance.includes('独立接手'))
  const resumed = ledger.at(-1)!
  const messages: { tool_calls?: { function: { name: string } }[] }[] = resumed.messages
  assert.equal(messages.flatMap(m => m.tool_calls ?? []).filter(c => c.function.name === 'dispatch_team').length, 1)
  const received = resumed.input
  assert.match(received, /开发者.*developer/s)
  assert.match(received, /核对者.*experiment/s)
  assert.ok(received.includes('接续版本：' + developer.revision))
  const reports = JSON.parse(received.match(/本轮回报：(.+)/)![1])
  assert.equal(reports.length, 2)
  for (const report of reports) {
    const child = task.reviews.find(r => r.id === report.id)!
    assert.equal(child.parentRunId, id)
    assert.equal(child.inputTree, origin.inputTree)
    assert.equal(report.executor, child.executor)
    assert.equal(report.inputTree, origin.inputTree)
    assert.equal(report.revision, child.revision)
    const notes = task.board.filter(e => e.runId === child.id && e.author === child.executor)
    assert.equal(notes.length, 1)
    assert.ok(notes[0].text.includes(child.access === 'develop' ? 'developer' : 'experiment'))
  }
})
