import assert from 'node:assert/strict'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { bindRunMethod, runMethod } from '../src/team-rounds.ts'
import type { Task } from '../src/model.ts'
import { calls, launch, prepare, temporaryRoot, waitRun } from './fixture.ts'

const crash = new URL('./continuation-crash.mjs', import.meta.url)

test('只给原委托标记显式调用，独立接手和父分支重启仍用同一修订，新委派不继承', { timeout: 35000 }, async t => {
  const held = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let app = await launch(undefined, {
    preload: new URL('data:text/javascript,process.env.SWITCHBOARD_SLOTS="1"'),
    async beforeReply() { held.resolve(); await release.promise },
  })
  const dir = app.dir
  const file = join(dir, 'board.sqlite')
  t.after(async () => {
    release.resolve()
    await app.close()
    for (const path of [dir, dir + '-samples']) rmSync(path, { recursive: true, force: true })
  })
  const { agentId, projectId } = await prepare(app, app.second, 'lead')
  await app.request('/agents', { name: '开发者', role: '协作', provider: 'lab', model: 'scout' })
  await app.request('/tasks', { goal: '开发分工起点', projectId })
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  await app.request('/tasks', { goal: '私信回执核对' })
  await app.request('/tasks/2/runs', { agentId: 2, requestId: 'occupy' })
  await held.promise
  const { id } = await app.request('/tasks/1/runs', { agentId, transferId: team.teamChanges[0].id, requestId: 'owner' })
  const choice = { name: 'sample', revision: 'a'.repeat(64) }
  const db = new DatabaseSync(file, { timeout: 1500 })
  try {
    bindRunMethod(db, id, choice)
    bindRunMethod(db, id, choice)
    assert.deepEqual(runMethod(db, id), { choice, originRunId: id, invoke: true, worker: false })
    assert.throws(() => bindRunMethod(db, id, { ...choice, revision: 'b'.repeat(64) }), /方法/)
  } finally { db.close(); release.resolve() }
  const resumed = await t.waitFor(async () => {
    const tasks: Task[] = await app.request('/tasks')
    const run = tasks.find(task => task.id === 1)!.runs.find(run => run.resumedFrom === id)
    assert.ok(run)
    return run
  }, { timeout: 15000 })
  await waitRun(app, resumed.id, r => r.status === 'succeeded')
  await app.close()
  app = await launch(dir)
  const tasks: Task[] = await app.request('/tasks')
  const [child] = tasks.find(task => task.id === 1)!.reviews
  const fresh = await app.request('/tasks/1/runs', { agentId, requestId: 'fresh' })
  await waitRun(app, fresh.id, r => r.status === 'succeeded')
  const reopened = new DatabaseSync(file, { readOnly: true, timeout: 1500 })
  try {
    assert.deepEqual(runMethod(reopened, child.id), { choice, originRunId: id, invoke: false, worker: true })
    assert.deepEqual(runMethod(reopened, resumed.id), { choice, originRunId: id, invoke: false, worker: false })
    assert.equal(runMethod(reopened, fresh.id), undefined)
  } finally { reopened.close() }
})

test('单工位：父安排和子回报分别落库后退出，原分支只收到一次署名、分歧及实际版本', { timeout: 55000 }, async t => {
  const dir = temporaryRoot('team-handoff-')
  async function boot(condition?: string) {
    if (condition) writeFileSync(join(dir, 'crash-at'), JSON.stringify({ when: 'after', condition }))
    const preload = new URL('data:text/javascript,process.env.SWITCHBOARD_SLOTS="1";' + (condition ? `import "${crash.href}"` : ''))
    return launch(dir, { preload })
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
    await assert.rejects(app.close(), /SIGKILL/)
    assert.deepEqual(calls(dir).map(c => c.model), condition ? ['lead'] : ['lead', 'scout', 'scout'])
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
  const received = ledger.at(-1)!.input
  assert.match(received, /开发者.*developer/s)
  assert.match(received, /核对者.*experiment/s)
  assert.ok(received.includes('接续版本：' + developer.revision))
  const reports = JSON.parse(received.match(/本轮回报：(.+)/)![1])
  assert.equal(reports.length, 2)
  for (const report of reports) {
    const child = task.reviews.find(r => r.id === report.id)!
    assert.equal(child.parentRunId, id)
    assert.equal(report.executor, child.executor)
    assert.equal(report.inputTree, origin.inputTree)
    assert.equal(report.revision, child.revision)
    const notes = task.board.filter(e => e.runId === child.id && e.author === child.executor)
    assert.equal(notes.length, 1)
    assert.ok(notes[0].text.includes(child.access === 'develop' ? 'developer' : 'experiment'))
  }
})
