import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { cancellationTarget } from '../src/task-state.ts'
import { launch, temporaryRoot, waitRun } from './fixture.ts'

async function submit(app: Awaited<ReturnType<typeof launch>>, goal: string) {
  const { id: agentId } = await app.request('/agents', { name: '编辑', role: '编辑', provider: 'lab', model: 'scout' })
  const { id } = await app.request('/tasks', { goal })
  return (await app.request(`/tasks/${id}/runs`, { agentId, requestId: crypto.randomUUID() })).id as string
}

for (const revoke of [false, true]) test('真实暂存后中断，重启接续' + (revoke ? '，错误重交撤销旧稿' : '，只补说明'), { timeout: 30000 }, async t => {
  const dir = temporaryRoot('artifact-retry-')
  writeFileSync(join(dir, 'crash-at'), 'before')
  let app = await launch(dir, { preload: new URL('./artifact-crash.ts', import.meta.url) })
  t.after(() => app.close())
  const id = await submit(app, '分开交回稿件与说明' + (revoke ? '，撤销旧稿' : ''))
  await t.waitFor(async () => assert.rejects(fetch(app.url + '/api/desk', { signal: AbortSignal.timeout(1500) })), { timeout: 10000 })
  await assert.rejects(app.close(), /81/)
  app = await launch(dir)
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  await waitRun(app, id, r => r.status === 'interrupted')
  const draft = db.prepare('SELECT digest FROM artifact_drafts WHERE runId=?').get(id)!
  assert.ok(draft.digest)
  const original = await app.request(`/runs/${id}/report`)
  assert.equal(original.hasArtifact, false)
  assert.ok(original.events.some((e: { tool: string; result: string }) => e.tool === 'prepare_artifact' && e.result.includes(String(draft.digest))))
  const retry = () => app.request(`/runs/${id}/retry`, { requestId: 'resume' })
  const canceled = await app.request('/tasks/1/cancel', cancellationTarget((await app.request('/desk')).tasks[0]))
  await assert.rejects(retry(), /已取消/)
  await app.request('/tasks/1/reopen', canceled)
  const next = await retry()
  assert.notEqual(next.id, id)
  assert.equal((await retry()).id, next.id)
  const done = await waitRun(app, next.id, r => r.status !== 'running')
  assert.equal(done.retryOf, id)
  assert.equal(done.output, '只补最后说明。')
  const path = `/runs/${next.id}`
  const report = await app.request(path + '/report')
  assert.equal(report.events.filter((e: { tool: string }) => e.tool === 'prepare_artifact').length, Number(revoke))
  if (revoke) {
    assert.equal(done.status, 'failed')
    assert.match(done.error!, /prepare_artifact/)
    const again = await app.request(path + '/retry', { requestId: 'again' })
    const blocked = await waitRun(app, again.id, r => r.status !== 'running')
    assert.equal(blocked.status, 'failed')
    assert.match(blocked.error!, /prepare_artifact/)
    assert.equal(db.prepare("SELECT count(*) n FROM activity WHERE runId=? AND tool='prepare_artifact'").get(again.id)!.n, 0)
    assert.equal(db.prepare('SELECT count(*) n FROM deliveries').get()!.n, 0)
    return
  }
  assert.equal(done.status, 'succeeded')
  assert.equal(report.hasArtifact, true)
  assert.equal(db.prepare('SELECT count(*) n FROM deliveries').get()!.n, 1)
  await app.close()
  app = await launch(dir)
  const index = await app.request(path + '/artifact')
  assert.equal(index.kind, 'snapshot')
  assert.equal(index.digest, draft.digest)
  assert.equal((await app.request(path + '/artifact/sections/opening')).blocks[0].text, '黄昏，雨停了。')
  assert.equal((await app.request(`/runs/${id}/report`)).hasArtifact, false)
})

test('已交付快照整行丢失，重启后仍可查说明，不以说明替代作品', { timeout: 30000 }, async t => {
  let app = await launch()
  t.after(() => app.close())
  const id = await submit(app, '分开交回稿件与说明')
  await waitRun(app, id, r => r.status === 'succeeded')
  const path = `/runs/${id}`
  assert.equal((await app.request(path + '/artifact')).kind, 'snapshot')
  await app.close()
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  try { assert.equal(db.prepare('DELETE FROM artifacts WHERE runId=?').run(id).changes, 1) } finally { db.close() }
  app = await launch(app.dir)
  const report = await app.request(path + '/report')
  assert.equal(report.output, '执行说明：已核对来源。')
  assert.equal(report.hasArtifact, true)
  for (const suffix of ['', '/sections/opening', '/hints', '/export', '/assets/file']) {
    const res = await fetch(app.url + '/api' + path + '/artifact' + suffix)
    assert.equal(res.status, 409)
    assert.match((await res.json()).error, /作品清单缺失.*无法读取作品/)
  }
})
