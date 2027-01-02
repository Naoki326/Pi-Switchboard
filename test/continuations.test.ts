import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { historicalDeliveries } from './historical-deliveries.ts'
import { oldHost, round } from './continuation-fixture.ts'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { calls, launch, prepare, temporaryRoot, waitRun } from './fixture.ts'
import { sameProviderAt } from './work-provider.ts'
import type { Task } from '../src/model.ts'
import { cancellationTarget } from '../src/task-state.ts'

async function crashAt(t: TestContext, condition: string, when = 'after',
  boot: typeof launch | 'sameProvider' = launch, beforeReply?: (dir: string) => void) {
  const dir = temporaryRoot('continuation-')
  writeFileSync(join(dir, 'crash-at'), JSON.stringify({ when, condition }))
  const start = boot === 'sameProvider' ? await sameProviderAt(t, dir) : (preload?: URL) => {
    if (!preload) return launch(dir)
    return boot(dir, { preload, beforeReply: async () => beforeReply?.(dir) })
  }
  let app = await start(new URL('./continuation-crash.mjs', import.meta.url))
  let closed = false
  t.after(async () => {
    if (!closed) await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    get app() { return app },
    async crashed() {
      await t.waitFor(async () => assert.rejects(fetch(app.url + '/api/desk', { signal: AbortSignal.timeout(1200) })), { timeout: process.platform === 'win32' ? 36000 : 15000 })
      closed = true
      await assert.rejects(app.close(), process.platform === 'win32' ? /服务异常退出 1$/ : /SIGKILL/)
      if (process.platform === 'win32') assert.equal(readFileSync(join(dir, 'crashed-' + when), 'utf8'), readFileSync(join(dir, 'crash-at'), 'utf8'))
    },
    async restart() {
      if (!closed) await app.close()
      app = await start()
      closed = false
    },
  }
}

test('公会大厅修复上线不等于解阻，原版本核查和另一路交付均满足后崩溃，仍只修改一次', { timeout: 60000 }, async t => {
  const f = await crashAt(t, 'SELECT 1 FROM task_dependencies WHERE runId IS NOT NULL')
  const { projectId, agentId } = await prepare(f.app)
  await f.app.request('/tasks', { goal: '从指定公会大厅版本继续修改', projectId })
  for (const goal of ['修复版本归属核对', '核对素材清单']) await f.app.request('/tasks/1/children', { goal, ownerAgentId: agentId })
  const db = new DatabaseSync(join(f.app.dir, 'board.sqlite'))
  const at = new Date().toISOString()
  const runId = crypto.randomUUID(), releaseId = crypto.randomUUID(), revision = 'a'.repeat(40)
  db.prepare(`INSERT INTO runs(id,requestId,taskId,executor,agentId,startedAt,endedAt,status,output,revision,cwd,access)
    VALUES (?,?,2,'北辰',?,?,?,'succeeded','修复已交回',?,?,'develop')`).run(runId,runId,agentId,at,at,revision,f.app.project)
  historicalDeliveries(db, [runId])
  db.prepare(`INSERT INTO releases(id,requestId,runId,revision,status,message,updatedAt)
    VALUES (?,?,?,?,'succeeded','已上线',?)`).run(releaseId,releaseId,runId,revision,at)
  db.close()
  const parent = async () => (await f.app.request('/tasks') as Task[]).find(task => task.id === 1)!
  const manage = (body: object) => f.app.request('/tasks/1/dependencies', body)
  const { id: planId } = await manage({ target: 1, agentId, step: '修改大厅', action: '从原版本接续', requestId: 'guild',
    inputs: [{ kind: 'verification', source: 2, runId, condition: '指定公会大厅版本可以继续开发' }, { kind: 'delivery', source: 3 }] })
  assert.equal((await parent()).runs.length, 0)
  const check = { op: 'verify', planId, inputIndex: 0, releaseId }
  await manage({ ...check, passed: false, evidence: '版本归属仍未核实', next: '核对检出树' })
  const other = await f.app.request('/tasks/3/runs', { agentId, requestId: 'materials' })
  await waitRun(f.app, other.id, run => run.status === 'succeeded')
  assert.equal((await parent()).runs.length, 0)
  await assert.rejects(manage({ ...check, passed: true, evidence: '已检出原版本，树一致' }))
  await f.crashed()
  await f.restart()
  const next = (await parent()).runs[0]
  const result = await waitRun(f.app, next.id, run => run.status !== 'running')
  assert.equal(result.status, 'succeeded', result.error ?? '')
  await f.restart()
  const final = await parent()
  assert.equal(final.runs.length, 1)
  assert.equal(final.dependencies![0].runId, next.id)
  assert.equal(final.dependencies![0].inputs[0].checks?.length, 2)
  assert.equal(calls(f.app.dir).filter(c => c.input.includes('已检出原版本，树一致')).length, 1)
})

test('首步程序已交回，第二步派发前退出，恢复只在原树执行第二步', { timeout: 60000 }, async t => {
  const f = await crashAt(t, 'SELECT 1 FROM runs WHERE sourceRunId IS NOT NULL')
  const { agentId, projectId } = await prepare(f.app)
  const program = { kind: 'program', agentId, retries: 0, timeoutSeconds: 10 }
  const flow = await f.app.request('/workflows', { name: '生成清单', enabled: true, goal: '核实清单内容', steps: [
    { ...program, id: 'prepare', text: 'printf ready > first', verify: 'grep -qx ready first' },
    { ...program, id: 'next', text: 'cp first final', verify: 'grep -qx ready final' },
  ] })
  await f.app.request(`/workflows/${flow.id}/start`, { requestId: 'start', projectId, revision: flow.revision })
  await f.crashed()
  await f.restart()
  const [task]: Task[] = await f.app.request('/tasks')
  assert.equal(task.runs.length, 2)
  const [next, first] = task.runs
  assert.equal(first.status, 'succeeded')
  const result = await waitRun(f.app, next.id, run => run.status !== 'running')
  assert.equal(result.status, 'succeeded', result.error ?? '')
  assert.ok(result.revision && result.revision !== first.revision)
  await f.restart()
  await t.waitFor(async () => assert.equal((await f.app.request('/workflows')).instances[0].status, 'completed'), { timeout: 5000 })
  assert.deepEqual((await f.app.request('/tasks'))[0].runs.map((r: { id: string }) => r.id), [next.id, first.id])
  assert.deepEqual(calls(f.app.dir), [])
})

test('答复只记录不启动，明确继续后提交即退出，重启只送原话题一次', { timeout: 30000 }, async t => {
  const f = await crashAt(t, 'SELECT 1 FROM runs WHERE replyTo IS NOT NULL', 'after', 'sameProvider')
  const { id: agentId } = await f.app.request('/agents', { name: '负责人', role: '核查', provider: 'lab', model: 'lead' })
  await f.app.request('/tasks', { goal: '核对研究范围' })
  const { id } = await f.app.request('/tasks/1/runs', { agentId, collaborate: true, requestId: 'ask' })
  const origin = await waitRun(f.app, id, r => r.status === 'succeeded')
  const [task]: Task[] = await f.app.request('/tasks')
  const question = task.board.find(e => e.kind === 'question')!
  const path = `/board/${question.id}/answer`
  const text = '只比较公开条款'
  assert.equal((await f.app.request(path, { text, resume: false })).id, null)
  assert.equal((await f.app.request('/tasks'))[0].runs.length, 1)
  await assert.rejects(f.app.request(path, { text, resume: true }))
  await f.crashed()
  await f.restart()
  const next = await f.app.request(path, { text, resume: true })
  const result = await waitRun(f.app, next.id, r => r.status !== 'running')
  assert.equal(result.status, 'succeeded')
  assert.equal(result.sessionId, origin.sessionId)
  await f.restart()
  assert.equal((await f.app.request('/tasks'))[0].runs.length, 2)
  assert.equal(calls(f.app.dir).filter(r => r.input.includes('本次继续依据：' + text)).length, 1)
})

test('轮次私信提交后重启，原收信人只处理一次，黑板不含私信', { timeout: 35000 }, async t => {
  const f = await crashAt(t, "SELECT 1 FROM mail WHERE fromId IS NOT NULL AND status='queued'")
  await round(f.app, '调研本地协作框架')
  await f.crashed()
  await f.restart()
  await t.waitFor(async () => assert.equal((await f.app.request('/mail'))[0].status, 'succeeded'), { timeout: 7000 })
  await t.waitFor(async () => assert.ok((await f.app.request('/tasks'))[0].board.some((e: {kind: string}) => e.kind === 'question')), { timeout: 7000 })
  await f.restart()
  const [mail] = await f.app.request('/mail')
  assert.equal(mail.agentId, 2)
  assert.ok(mail.answer)
  assert.ok(!JSON.stringify(await f.app.request('/tasks')).includes(mail.answer))
  assert.equal(calls(f.app.dir).filter(c => c.input.includes('本次问题：' + mail.question)).length, 1)
  assert.ok(calls(f.app.dir).at(-1)!.input.includes(mail.answer))
})

test('旧版已登记接续但去向未明，升级中断和二次升级保留原号与署名，不重发', { timeout: 45000 }, async t => {
  const old = await oldHost()
  t.after(old.cleanup)
  const f = await crashAt(t, 'SELECT 1 FROM runs WHERE resumedFrom IS NOT NULL', 'after', old.launch)
  const root = await round(f.app)
  await f.crashed()
  const dir = f.app.dir
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  const original = db.prepare('SELECT id FROM runs WHERE resumedFrom=?').get(root)!
  db.close()
  writeFileSync(join(dir, 'crash-at'), JSON.stringify({ when: 'upgrade', condition: 'SELECT 1' }))
  await assert.rejects(launch(dir, { preload: new URL('./continuation-crash.mjs', import.meta.url) }), /服务启动失败/)
  for (let i = 0; i < 2; i++) {
    await f.restart()
    const [task]: Task[] = await f.app.request('/tasks')
    assert.deepEqual(task.runs.map(r => r.id), [original.id, root])
    assert.equal(task.runs[0].status, 'interrupted')
    assert.equal(task.runs[0].supervision?.state, 'blocked')
    assert.deepEqual(task.reviews.map(r => r.executor).sort(), ['林深', '青禾'])
    assert.equal(calls(dir).length, 3)
  }
})

for (const action of ['停止整轮', '取消再重开', '接回', '停止私信轮']) {
  test(`${action}撤销尚未认领的分工，重启不再送达`, { timeout: process.platform === 'win32' ? 45000 : 25000 }, async t => {
    let app = await launch()
    t.after(async () => { await app.close(); rmSync(app.dir, { recursive: true, force: true }) })
    const privateRound = action === '停止私信轮'
    const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
    db.exec(`CREATE TRIGGER hold_claim BEFORE UPDATE OF state ON continuations
      WHEN new.state='claimed' AND new.kind='${privateRound ? 'mail' : 'branch'}' BEGIN SELECT raise(ignore); END`)
    db.close()
    const root = await round(app, privateRound ? '调研本地协作框架' : undefined)
    await t.waitFor(async () => {
      const [task]: Task[] = await app.request('/tasks')
      if (privateRound) assert.equal(task.consultations[0]?.status, 'queued')
      else assert.equal(task.reviews.length, 2)
    }, { timeout: process.platform === 'win32' ? 25000 : 10000 })
    const [task]: Task[] = await app.request('/tasks')
    const count = calls(app.dir).length
    if (action === '取消再重开') {
      const receipt = await app.request('/tasks/1/cancel', cancellationTarget(task))
      await app.request('/tasks/1/reopen', receipt)
    } else if (action === '接回') {
      await app.request('/tasks/1/team', { revision: task.teamChanges.at(-1)!.id, ownerAgentId: null, participantIds: task.participantIds })
    } else {
      const id = privateRound ? task.consultations[0].runId : root
      assert.equal((await app.request(`/runs/${id}/stop`, {})).requested, true)
    }
    await app.close()
    const offline = new DatabaseSync(join(app.dir, 'board.sqlite'))
    offline.exec('DROP TRIGGER hold_claim')
    offline.close()
    app = await launch(app.dir)
    const [stopped]: Task[] = await app.request('/tasks')
    if (privateRound) assert.equal(stopped.consultations[0].status, 'stopped')
    else assert.deepEqual(stopped.reviews.map(r => r.status), ['stopped', 'stopped'])
    assert.equal(calls(app.dir).length, count)
  })
}

test('轮次监督重试已派发后失联，不再自动追加尝试', { timeout: process.platform === 'win32' ? 60000 : 35000 }, async t => {
  const f = await crashAt(t, 'SELECT 1 FROM runs WHERE retryOf IS NOT NULL', 'after', launch, dir => {
    if (calls(dir).length === 4) throw new Response('busy', { status: 503 })
  })
  await round(f.app)
  await f.crashed()
  await f.restart()
  const [task]: Task[] = await f.app.request('/tasks')
  assert.ok(task.runs[0].retryOf)
  assert.match(task.runs.find(run => run.id === task.runs[0].retryOf)!.error!, /HTTP 503/)
  assert.equal(task.runs[0].status, 'interrupted')
  assert.equal(task.runs[0].supervision?.state, 'blocked')
})

test('子任务程序已派发后失联，不用程序重试次数重发未知结果', { timeout: process.platform === 'win32' ? 60000 : 30000 }, async t => {
  const f = await crashAt(t, "SELECT 1 FROM runs WHERE model='program' AND status='running'")
  const { id: projectId } = await f.app.request('/projects', { path: f.app.project })
  for (const name of ['统筹', '甲', '乙']) await f.app.request('/agents', { name, role: '制作', provider: 'lab', model: 'scout' })
  await f.app.request('/tasks/advance', { goal: '无人值守合成程序分工撤回', projectId, agentId: 1, requestId: 'machine' })
  await f.crashed()
  await f.restart()
  const tasks: Task[] = await f.app.request('/tasks')
  const child = tasks.find(task => task.id === 3)!
  assert.equal(child.runs[0].status, 'interrupted')
  assert.equal(child.runs[0].supervision?.state, 'blocked')
  // 负责人和另一子任务仍可能在恢复工作区，等它们收尾后再核对程序没有重发。
  const settled = await t.waitFor(async () => {
    const current: Task[] = await f.app.request('/tasks')
    assert.ok(current.every(task => task.runs.every(run => run.status !== 'running')))
    return current
  }, { timeout: process.platform === 'win32' ? 36000 : 15000 })
  assert.deepEqual(settled.find(task => task.id === child.id)!.runs.map(run => run.id), [child.runs[0].id])
})

test('已认领后失联，监督不再另起尝试', { timeout: 30000 }, async t => {
  const f = await crashAt(t, "SELECT 1 FROM continuations WHERE kind='round' AND state='claimed'")
  const root = await round(f.app)
  await f.crashed()
  await f.restart()
  await f.restart()
  const [task]: Task[] = await f.app.request('/tasks')
  assert.equal(task.runs.length, 2)
  assert.equal(task.runs[0].resumedFrom, root)
  assert.equal(task.runs[0].status, 'interrupted')
  assert.equal(task.runs[0].supervision?.state, 'blocked')
  assert.equal(calls(f.app.dir).length, 3)
})

for (const when of ['before', 'after']) test(`两份回报收齐，接续提交 ${when} 中断，重开两次只兑现一次`, { timeout: 45000 }, async t => {
  const f = await crashAt(t, 'SELECT 1 FROM runs WHERE resumedFrom IS NOT NULL', when)
  const root = await round(f.app)
  await f.crashed()
  const db = new DatabaseSync(join(f.app.dir, 'board.sqlite'), { readOnly: true })
  const pending = db.prepare('SELECT id FROM runs WHERE resumedFrom=?').all(root)
  db.close()
  assert.equal(pending.length, when === 'after' ? 1 : 0)
  assert.equal(calls(f.app.dir).length, 3)
  await f.restart()
  const [task]: Task[] = await f.app.request('/tasks')
  const next = task.runs.find(r => r.resumedFrom === root)!
  if (pending.length) assert.equal(next.id, pending[0].id)
  const result = await waitRun(f.app, next.id, r => r.status !== 'running')
  assert.equal(result.status, 'succeeded', result.error ?? '')
  assert.match(result.output, /LangGraph/)
  await f.restart()
  const [final]: Task[] = await f.app.request('/tasks')
  assert.deepEqual(final.runs.map(r => r.id), [next.id, root])
  assert.deepEqual(calls(f.app.dir).map(r => r.model), ['lead', 'scout', 'scout', 'lead'])
})
