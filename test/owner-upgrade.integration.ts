import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { assertRejectsResourceSchema } from './obsolete-server.ts'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import type { Mail } from '../src/mail.ts'
import type { Task } from '../src/model.ts'
import { calls, launch, temporaryRoot, waitRun } from './fixture.ts'
import { productionRows, requestCount, times } from './owner-dialog.ts'
import { seedOwner } from './owner-fixture.ts'
import { receiptSource, replayBatch } from './owner-receipt-fixture.ts'

type App = Awaited<ReturnType<typeof launch>>

async function ask(app: App, question: string, replyTo?: number) {
  const { id } = await app.request('/mail', { agentId: 1, requestId: crypto.randomUUID(), question, replyTo,
    context: replyTo ? undefined : { taskId: 7 } })
  await app.request(`/mail/${id}/wake`, {})
  for (let i = 0; i < 300; i++) {
    const letter = (await app.request('/mail') as Mail[]).find(m => m.id === id)!
    if (letter.status === 'succeeded') {
      assert.equal(letter.replyTo, replyTo ?? null)
      assert.equal(letter.question, question)
      assert.ok(letter.answer)
      return letter
    }
    assert.ok(['running', 'queued'].includes(letter.status), letter.error ?? letter.status)
    await delay(50)
  }
  throw Error(`等待原信 ${id} 回信超时`)
}

function database(dir: string) {
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(r => String(r.name))
    const rows = (table: string) => tables.includes(table) ? db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() : undefined
    return { tables, batches: rows('outcome_batches'), receipts: rows('outcome_receipts'), answers: rows('owner_answers') }
  } finally { db.close() }
}

function checkLedger(dir: string, letters: Mail[], sentBeforeUpgrade: number) {
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  try {
    const work = { account: 'project:1', reason: '工作 #7 · 普通优先级', urgency: 'commitment' }
    const topic = { account: `topic:${letters[0].id}`, reason: '等待答复', urgency: 'interactive' }
    const investments = db.prepare(`SELECT taskId,runId,mailId,exclusive,data FROM investments
      ORDER BY taskId IS NULL,taskId,mailId`).all()
    assert.deepEqual(investments.map(({ data, ...owner }) => ({ ...owner, data: JSON.parse(String(data)) })), [
      ...[7, 16].map(taskId => ({ taskId, runId: null, mailId: null, exclusive: null, data: work })),
      ...letters.map(({ id }) => ({ taskId: null, runId: null, mailId: id, exclusive: null, data: topic })),
    ])

    const replies = letters.slice(1)
    const attempts = db.prepare('SELECT kind,owner,source FROM outbound_attempts ORDER BY rowid').all()
    assert.equal(attempts.length, requestCount(dir) - sentBeforeUpgrade)
    assert.deepEqual([...new Set(attempts.map(a => `${a.kind}:${a.owner}`))], replies.map(m => `mail:${m.id}`))
    const sources = db.prepare('SELECT source FROM outbound_sources').all()
    assert.deepEqual(new Set(sources.map(s => s.source)), new Set(attempts.map(a => a.source)))
    assert.deepEqual(db.prepare('SELECT * FROM outbound_bindings').all(), [])
    assert.deepEqual(db.prepare('SELECT * FROM run_methods').all(), [])
    const sessions = db.prepare('SELECT kind,owner,sessionId FROM session_handoffs ORDER BY rowid').all()
    assert.deepEqual(sessions.map(s => [s.kind, s.owner, s.sessionId]), replies.map(m => ['mail', String(m.id), m.sessionId]))
  } finally { db.close() }
}

const base = process.env.OWNER_BASE

test('升级后拒绝不兼容的旧软件，重启仍保留原信、指定交付、回执和读取版本，不重发', {
  timeout: 90000,
}, async t => {
  mkdirSync('.scratch', { recursive: true })
  const copy = mkdtempSync(resolve('.scratch/owner-old-'))
  t.after(() => rmSync(copy, { recursive: true, force: true }))
  const input = execFileSync('git', ['archive', 'a087684', 'package.json', 'src', 'web', 'test'], {
    cwd: base, timeout: 15000, maxBuffer: 32 * 1024 * 1024,
  })
  execFileSync('tar', ['-xf', '-'], { input, cwd: copy, timeout: 15000 })
  const old: typeof import('./fixture.ts') = await import(pathToFileURL(join(copy, 'test/fixture.ts')).href)
  const dir = temporaryRoot('owner-upgrade-')
  const preload = new URL('./owner-clock.mjs', import.meta.url)
  const start = (boot: typeof launch, step: number) => {
    writeFileSync(join(dir, 'clock.txt'), times[step])
    return boot(dir, { preload })
  }
  let app = await start(old.launch, 0)
  try {
    const { agentId } = seedOwner(dir)
    const legacy = new DatabaseSync(join(dir, 'board.sqlite'))
    try {
      const brief = { key: 'sample', goal: '样片工作线16', ownerAgentId: agentId, criteria: '核对样片', requirementKeys: [] }
      const plan = legacy.prepare(`INSERT INTO work_plans(sourceId,taskId,projectId,sourceTransfer,transferId,planKey,brief)
        SELECT 7,16,1,src.id,dst.id,?,? FROM team_changes src, team_changes dst
        WHERE src.taskId=7 AND dst.taskId=16 AND src.kind='transfer' AND dst.kind='transfer'`)
        .run(brief.key, JSON.stringify(brief))
      assert.equal(plan.changes, 1)
    } finally { legacy.close() }
    const goal = '比较旧版交付方案'
    const { id } = await app.request('/tasks', { goal })
    const run = await app.request(`/tasks/${id}/runs`, { agentId, requestId: 'old-delivery' })
    const delivery = await waitRun(app, run.id, r => r.status === 'succeeded')
    assert.match(delivery.output, /比较旧版交付方案/)
    await app.request(`/tasks/${id}/accept`, { runId: delivery.id })
    const original = await ask(app, '私聊样本，整体进展如何？')
    assert.deepEqual(original.context, { taskId: 7 })
    const letters = [original]
    const before = database(dir)
    const added = [
      'artifact_versions', 'continuations', 'delivery_submissions', 'investments', 'mail_actions', 'mail_dispositions',
      'outbound_attempts', 'outbound_bindings', 'outbound_sources', 'outcome_batches', 'outcome_receipts',
      'owner_answers', 'project_resources', 'run_action_refs', 'run_methods', 'run_resources', 'session_handoffs',
    ]
    assert.deepEqual(before.tables.filter(name => added.includes(name)), [])
    const counts = productionRows(dir)
    const history = async () => {
      const tasks: Task[] = await app.request('/tasks')
      const task = tasks.find(task => task.id === id)!
      assert.equal(task.acceptedRunId, delivery.id)
      const accepted = task.runs.find(r => r.id === delivery.id)!
      assert.equal(accepted.output, delivery.output)
      assert.equal(accepted.sessionId, delivery.sessionId)
      const root = tasks.find(task => task.id === 7)!
      assert.equal(root.ownerAgentId, agentId)
      assert.doesNotMatch(JSON.stringify(root.board), /私聊样本/)
      return { goal: root.goal, board: root.board, internal: tasks.find(task => task.id === 16)!.internal,
        deliveries: task.acceptances }
    }
    const preserved = await history()
    assert.equal(preserved.internal?.length, 79)
    const sent = requestCount(dir)
    const checkHistory = async () => {
      assert.deepEqual(await history(), preserved)
      const mail: Mail[] = await app.request('/mail')
      const content = ({ id, agentId, question, answer, context, replyTo, status, taskId, sessionId }: Mail) =>
        ({ id, agentId, question, answer, context, replyTo, status, taskId, sessionId })
      assert.deepEqual(mail.reverse().map(content), letters.map(content))
      checkLedger(dir, letters, sent)
    }
    const restart = async (boot: typeof launch, step: number) => {
      const requests = requestCount(dir)
      await app.close()
      app = await start(boot, step)
      await checkHistory()
      assert.equal(requestCount(dir), requests, '重启或读取历史不应重发请求')
    }

    const post = receiptSource(dir, 7, 1)
    const batch = replayBatch(true)
    await app.close()
    await assert.rejects(launch(dir, { preload: new URL('./interrupt-action-upgrade.mjs', import.meta.url) }), /服务启动失败 79/)
    const partial = database(dir)
    assert.ok(partial.tables.includes('run_action_refs'))
    assert.equal(requestCount(dir), sent)
    app = await start(launch, 1)
    await checkHistory()
    assert.equal(requestCount(dir), sent)
    t.diagnostic('动作引用表落库后强制退出，重启读回原交付、信件和内部记录，无新增请求')
    const upgraded = database(dir)
    assert.deepEqual(upgraded.tables.filter(name => !before.tables.includes(name)), added)
    assert.deepEqual(upgraded.answers, [])
    assert.deepEqual(productionRows(dir), { ...counts, outcome_receipts: 0 })
    const first = await post(app.url, batch)
    assert.equal(first.inserted, batch.events.length)
    const report = await ask(app, '说详细点', original.id)
    letters.push(report)
    const request = JSON.stringify(calls(dir).at(-1)!.messages)
    assert.match(request, /通过 258/)
    assert.match(request, /采纳 26\/62/)
    assert.equal(report.answer, '仅模拟接收，不代作判断。')
    const saved = database(dir)
    assert.equal(saved.batches?.length, 1)
    assert.equal(saved.receipts?.length, batch.events.length)
    assert.equal(saved.answers?.length, 1)
    const [answer] = saved.answers
    assert.equal(answer.mailId, report.id)
    assert.equal(answer.taskId, 7)
    assert.equal(answer.via, 'branch')
    const reading = JSON.parse(String(answer.reading))
    assert.ok(reading.version && reading.footer && request.includes(reading.version.slice(0, 12)))
    t.diagnostic(JSON.stringify({ added, before: counts, after: productionRows(dir), mailId: report.id, version: reading.version }))

    const probe = join(copy, 'rollback')
    mkdirSync(probe)
    const db = new DatabaseSync(join(dir, 'board.sqlite'))
    try { db.prepare('VACUUM INTO ?').run(join(probe, 'board.sqlite')) } finally { db.close() }
    assertRejectsResourceSchema(copy, probe)
    assert.deepEqual(database(dir), saved)
    await restart(launch, 2)
    const query = await ask(app, `工作 #${id} 核对现行工作 task_get ${id} ${delivery.id}`, report.id)
    letters.push(query)
    const result = JSON.parse(JSON.parse(query.answer!).content[0].text)
    assert.equal(result.readingRunId, delivery.id)
    assert.equal(result.acceptedRunId, delivery.id)
    assert.deepEqual(database(dir), saved)
    t.diagnostic(JSON.stringify({ afterRejectedRollback: { question: query.question, replyTo: query.replyTo,
      readingRunId: result.readingRunId, acceptedRunId: result.acceptedRunId, phase: result.phase } }))

    await restart(launch, 3)
    assert.deepEqual(database(dir), saved)
    const retry = await post(app.url, { ...batch, events: [...batch.events].reverse().concat(batch.events[0]) })
    assert.deepEqual(retry, { inserted: 0, receivedAt: first.receivedAt })
    assert.deepEqual(database(dir), saved)
    const follow = await ask(app, '说详细点', query.id)
    letters.push(follow)
    assert.equal(follow.answer, report.answer)
    assert.match(JSON.stringify(calls(dir).at(-1)!.messages), /通过 258/)
    assert.match(JSON.stringify(calls(dir).at(-1)!.messages), /采纳 26\/62/)
    const restored = database(dir)
    assert.equal(restored.answers?.length, 2)
    const [, latest] = restored.answers
    assert.equal(latest.mailId, follow.id)
    assert.equal(latest.taskId, 7)
    assert.equal(latest.via, 'answer')
    assert.equal(JSON.parse(String(latest.reading)).version, reading.version)
    assert.deepEqual({ ...restored, answers: restored.answers.slice(0, 1) }, saved)
    await checkHistory()
    assert.deepEqual(productionRows(dir), { ...counts, outcome_receipts: batch.events.length })
    assert.equal(calls(dir).length, 1 + letters.length)
    t.diagnostic(JSON.stringify({ restored: { mailId: follow.id, version: reading.version, retry, requests: requestCount(dir) } }))
  } finally { await app.close() }
})
