import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { calls, launch, prepare, waitRun } from './fixture.ts'

test('外部写入已生效但无回执：在用或未知时不唤醒，查证后模型再次要求同一操作也只发布一次', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  writeFileSync(join(app.dir, 'mcp.json'), JSON.stringify({ mcpServers: { fixture: {
    command: process.execPath, args: [join(process.cwd(), 'test/mcp-fixture.mjs'), 'recovery'], readOnly: ['operation_status'],
  } } }))
  await app.request('/tasks', { goal: '核对发布回执' })
  const { id } = await app.request(path, dispatch)
  const log = join(app.dir, 'calls.jsonl')
  const deadline = Date.now() + 15000
  while (!existsSync(log) && Date.now() < deadline) {
    const [approval] = (await app.request('/desk')).approvals ?? []
    if (approval) await app.request(`/approvals/${approval.id}`, { approved: true })
    await setTimeout(50)
  }
  const writes = () => readFileSync(log, 'utf8').split('\n').filter(l => l.includes('"name":"publish"')).length
  assert.equal(writes(), 1)
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const lost = await waitRun(next, id, r => r.status === 'interrupted')
  assert.match(lost.recovery!, /publish.*待核对/)
  let previous = id
  for (const state of ['running', 'unknown', 'completed']) {
    if (state === 'completed') unlinkSync(sessionFile(app.dir, lost.sessionId!))
    writeFileSync(join(app.dir, 'status'), state)
    const run = await next.request(`/runs/${previous}/retry`, { requestId: state })
    const result = await waitRun(next, run.id, r => r.status !== 'running', 7000)
    if (state !== 'completed') {
      assert.equal(result.status, 'failed')
      assert.match(result.error!, /publish.*待核对/)
      assert.equal(calls(app.dir).length, 1)
    } else {
      assert.equal(result.status, 'succeeded')
      assert.match(result.output, /未重复发布/)
      assert.match(result.recovery!, /publish.*已核实.*重建/)
      assert.match(calls(app.dir).at(-1)!.input, /release-61/)
    }
    previous = run.id
    assert.equal(writes(), 1)
  }
})

test('写入后退出：保留阶段快照和私有过程，接续读取实际文件，不重复改写或交付旧尝试', async t => {
  let turns = 0
  const app = await launch(undefined, { async beforeReply() { if (++turns === 3) await new Promise(() => {}) } })
  t.after(app.close)
  const config = await prepare(app)
  writeFileSync(join(app.project, 'private.txt'), '私有选项甲')
  await app.request('/tasks', { ...config, goal: '接续阶段写入' })
  const { id } = await app.request(path, dispatch)
  await waitRun(app, id, () => turns === 3)
  await app.close()
  writeFileSync(join(app.project, 'version.txt'), '错误起点')
  const next = await launch(app.dir)
  t.after(next.close)
  const lost = await waitRun(next, id, r => r.status === 'interrupted')
  assert.ok(lost.revision)
  const report = await next.request(`/runs/${id}/report`)
  assert.match(report.changes.patch, /阶段甲/)
  await assert.rejects(next.request('/tasks/1/accept', { runId: id, revision: lost.revision }))
  const run = await next.request(`/runs/${id}/retry`, retry)
  const done = await waitRun(next, run.id, r => r.status === 'succeeded')
  assert.equal(done.output, '阶段甲')
  assert.equal(done.revision, lost.revision)
  assert.match(JSON.stringify(calls(app.dir).at(-1)!.messages), /私有选项甲/)
  const events = (await next.request(`/runs/${run.id}/report`)).events
  assert.ok(!events.some((e: { tool: string; failed: number }) => e.tool === 'write' && !e.failed))
  assert.deepEqual(await next.request(`/runs/${id}/report`), report)
})

test('写者占用时只重试恢复；停止不会迟到投递，释放后一次接续', async t => {
  const app = await launch(undefined, { preload: new URL('./busy-session.ts', import.meta.url) })
  t.after(app.close)
  await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单' })
  const a = await app.request(path, dispatch)
  const first = await waitRun(app, a.id, r => r.status === 'succeeded')
  const busy = join(app.dir, 'busy')
  writeFileSync(busy, '')
  const start = async (requestId: string) => {
    const run = await app.request(path, { ...dispatch, requestId, sourceRunId: a.id, question: requestId })
    return waitRun(app, run.id, r => !!r.lastActivity?.includes('稍后重试'))
  }
  const stopped = await start('不应送达')
  await app.request(`/runs/${stopped.id}/stop`, {})
  await waitRun(app, stopped.id, r => r.status === 'stopped')
  const pending = await start('继续处理')
  assert.equal(calls(app.dir).length, 1)
  unlinkSync(busy)
  assert.ok(!existsSync(busy))
  const done = await waitRun(app, pending.id, r => r.status === 'succeeded')
  assert.equal(done.sessionId, first.sessionId)
  assert.equal(calls(app.dir).length, 2)
  assert.doesNotMatch(JSON.stringify(calls(app.dir)), /不应送达/)
})

test('空白、部分 JSONL、循环、内容损坏和旧执行缺定位：保留原证据，仅按共享起点重建', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单' })
  const source = await app.request(path, dispatch)
  const a = await waitRun(app, source.id, r => r.status === 'succeeded')
  const file = sessionFile(app.dir, a.sessionId!)
  const raw = readFileSync(file, 'utf8')
  const rows = raw.trim().split('\n').map(l => JSON.parse(l))
  for (const [label, data] of [
    ['空白', ''], ['部分 JSONL', raw + '{"type":'],
    ['循环', raw + JSON.stringify({ type: 'custom', id: 'loop', parentId: 'loop' }) + '\n'],
    ['内容损坏', rows.map(r => JSON.stringify(r.message?.role === 'assistant' ? { ...r, message: { role: 'assistant', content: null } } : r)).join('\n') + '\n'],
  ]) {
    writeFileSync(file, data)
    const more = await app.request(path, { ...dispatch, requestId: label, question: label, sourceRunId: a.id })
    const run = await waitRun(app, more.id, r => r.status !== 'running')
    assert.equal(run.sessionMode, 'rebuild', label)
    assert.equal(run.status, 'succeeded')
    assert.equal(readFileSync(file, 'utf8'), data)
  }
  await app.close()
  writeFileSync(file, raw)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  db.prepare('UPDATE runs SET sessionLeaf=NULL WHERE id=?').run(a.id)
  db.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const more = await next.request(path, { ...dispatch, requestId: 'legacy', question: '旧版补充', sourceRunId: a.id })
  const run = await waitRun(next, more.id, r => r.status === 'succeeded')
  assert.equal(run.sessionMode, 'rebuild')
  assert.match(run.recovery!, /未记录/)
  assert.match(calls(app.dir).at(-1)!.input, /已有成果.*旧版补充/s)
  assert.equal(readFileSync(file, 'utf8'), raw)
})

test('会话丢失后仍从指定旧版重建；历史库也丢失时不投递，补回原库才能接续', async t => {
  const app = await launch()
  t.after(app.close)
  const config = await prepare(app)
  writeFileSync(join(app.project, 'version.txt'), '宿主')
  for (const tag of 'ACXY') writeFileSync(join(app.project, `private-${tag}.txt`), `私有-${tag}`)
  await app.request('/tasks', { ...config, goal: '接续私有尝试' })
  const start = async (question?: string, sourceRunId?: string) => {
    const run = await app.request(path, { ...dispatch, requestId: question ?? 'a', question, sourceRunId })
    return waitRun(app, run.id, r => r.status !== 'running', 40000)
  }
  const a = await start()
  assert.equal((await start('C', a.id)).status, 'succeeded')
  unlinkSync(sessionFile(app.dir, a.sessionId!))
  const x = await start('X', a.id)
  assert.equal(x.sessionMode, 'rebuild')
  assert.match(x.recovery!, /缺失/)
  assert.equal((await app.request(`/runs/${x.id}/report`)).events[1].result, 'A')
  assert.doesNotMatch(JSON.stringify(calls(app.dir).at(-1)!.messages), /私有-C|交付说明 C/)
  const history = join(app.dir, 'development', a.id)
  renameSync(history, history + '.saved')
  const blocked = await start('Y', a.id)
  assert.equal(blocked.status, 'failed')
  assert.match(blocked.error!, /历史库缺失/)
  assert.equal(blocked.deliveryState, 'unsent')
  assert.equal(calls(app.dir).length, 3)
  renameSync(history + '.saved', history)
  const run = await app.request(`/runs/${blocked.id}/retry`, retry)
  const done = await waitRun(app, run.id, r => r.status === 'succeeded')
  assert.equal(done.sourceRunId, a.id)
  assert.equal((await app.request(`/runs/${run.id}/report`)).events[1].result, 'A')
})

const dispatch = { agentId: 1, requestId: 'original' }
const retry = { requestId: 'retry' }
const path = '/tasks/1/runs'

function sessionFile(dir: string, id: string) {
  const folder = join(dir, 'sessions')
  return join(folder, readdirSync(folder).find(f => f.endsWith(`${id}.jsonl`))!)
}

test('已写入但回执未到：按本次消息恢复，缺少证据时不把前次输入当成本次', async t => {
  let hold = false
  const app = await launch(undefined, { async beforeReply() { if (hold) await new Promise(() => {}) } })
  t.after(app.close)
  await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单' })
  const a = await app.request(path, dispatch)
  await waitRun(app, a.id, r => r.status === 'succeeded')
  const follow = { ...dispatch, requestId: 'follow', sourceRunId: a.id, question: '原意见唯一标记' }
  hold = true
  const { id } = await app.request(path, follow)
  const running = await waitRun(app, id, () => calls(app.dir).length === 2)
  await app.close()
  const file = sessionFile(app.dir, running.sessionId!)
  const raw = readFileSync(file, 'utf8')
  writeFileSync(file, raw.split('\n').filter(l => !l.includes('原意见唯一标记')).join('\n'))
  const uncertain = await launch(app.dir)
  t.after(uncertain.close)
  const unknown = await waitRun(uncertain, id, r => r.status === 'interrupted')
  assert.equal(unknown.deliveryState, 'unknown')
  await assert.rejects(uncertain.request(`/runs/${id}/retry`, retry), /送达.*核对/)
  await uncertain.close()
  writeFileSync(file, raw)
  const busy = join(app.dir, 'busy')
  writeFileSync(busy, '')
  const next = await launch(app.dir, { preload: new URL('./busy-session.ts', import.meta.url) })
  t.after(next.close)
  const pending = await waitRun(next, id, r => r.status === 'interrupted')
  assert.equal(pending.deliveryState, 'unknown')
  unlinkSync(busy)
  assert.ok(!existsSync(busy))
  const lost = await waitRun(next, id, r => r.deliveryState === 'received', 5000)
  assert.equal(lost.status, 'interrupted')
  assert.equal((await next.request(path, follow)).id, id)
  assert.equal(calls(app.dir).length, 2)
  const run = await next.request(`/runs/${id}/retry`, retry)
  const done = await waitRun(next, run.id, r => r.status === 'succeeded')
  assert.equal(done.retryOf, id)
  assert.equal(done.sessionId, lost.sessionId)
  assert.equal(done.question, follow.question)
  assert.equal(done.sourceRunId, a.id)
  assert.equal(calls(app.dir).length, 3)
  const last = calls(app.dir).at(-1)!
  assert.doesNotMatch(last.input, /原意见唯一标记|已有成果/)
  assert.equal(JSON.stringify(last.messages).split('原意见唯一标记').length, 2)
})

test('投递前退出：重发找回原状态，明确继续仅投递一次并关联中断记录', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单' })
  const { id } = await app.request(path, dispatch)
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const lost = await waitRun(next, id, r => r.status === 'interrupted')
  assert.equal(lost.deliveryState, 'unsent')
  assert.equal((await next.request(path, dispatch)).status, 'interrupted')
  assert.deepEqual(calls(app.dir), [])
  const resume = () => next.request(`/runs/${id}/retry`, retry)
  const run = await resume()
  assert.notEqual(run.id, id)
  assert.equal((await resume()).id, run.id)
  const done = await waitRun(next, run.id, r => r.status === 'succeeded')
  assert.equal(done.retryOf, id)
  assert.equal(done.deliveryState, 'received')
  assert.deepEqual((await next.request('/tasks'))[0].runs, [done, lost])
  assert.equal(calls(app.dir).length, 1)
})
