import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { evidencePage, type EvidenceQuery } from '../src/owner-evidence.ts'
import { ownerView, type OwnerView } from '../src/owner-view.ts'
import { productionRows, requestCount, times } from './owner-dialog.ts'
import { replayBatch, replayLab } from './owner-receipt-fixture.ts'

const cut = Date.parse(times[0])
const from = cut - 72 * 3600000
const branch = '私人分支/不可回显'
const signed = { category: 'receipts', kind: '编审', status: '通过' } as const
const stale = { status: 409 }

function collect(read: () => OwnerView, query: EvidenceQuery, total: number) {
  const refs: string[] = []
  let cursor = query.cursor
  do {
    const page = evidencePage(read(), branch, { ...query, cursor })
    assert.equal(page.total, total)
    assert.ok(page.rows.length <= 20 && (page.rows.length > 0 || total === 0))
    const json = JSON.stringify(page)
    assert.ok(Buffer.byteLength(json) <= 4096)
    assert.doesNotMatch(json, /私人分支|不可回显|私信正文|原始报错|\/tmp\//)
    refs.push(...page.rows.map(r => r.ref))
    assert.ok(refs.length <= total)
    cursor = page.next
  } while (cursor)
  return refs
}

test('重启后按原版逐页核对全部签收引用，撤回和转回原人都使旧标识失效', { timeout: 45000 }, async t => {
  const { app, start, at, post } = await replayLab()
  const batch = replayBatch(true)
  const expected = batch.events.filter(e => e.kind === signed.kind && e.status === signed.status)
  assert.equal(expected.length, 258)
  const file = join(app.dir, 'board.sqlite')
  let first: ReturnType<typeof evidencePage>
  try {
    await post(app.url, batch)
    // The first reader exits before the next one opens the restarted board.
    first = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite'
      import { ownerView } from '${import.meta.resolve('../src/owner-view.ts')}'
      import { evidencePage } from '${import.meta.resolve('../src/owner-evidence.ts')}'
      const db = new DatabaseSync(process.argv[1], { readOnly: true })
      const view = ownerView(db, 7, { from: ${from}, asOf: ${cut} })
      console.log(JSON.stringify(evidencePage(view, ${JSON.stringify(branch)}, ${JSON.stringify(signed)})))
      db.close()
    `, file], { encoding: 'utf8', timeout: 10000 }))
  } finally { await app.close() }
  assert.ok(first.next)
  const restarted = await start()
  t.after(restarted.close)
  const db = new DatabaseSync(file, { readOnly: true })
  t.after(() => db.close())
  let asOf = cut
  const read = (id = 7) => ownerView(db, id, { from, asOf: ++asOf })
  const before = productionRows(app.dir)
  const view = read()
  assert.deepEqual(JSON.parse(JSON.stringify(evidencePage(view, branch, { ...signed, cursor: first.readId }))), first)
  const query = { ...signed, cursor: first.next }
  const refs = [...first.rows.map(r => r.ref), ...collect(read, query, 258)]
  assert.deepEqual(refs.sort(), expected.map(e => e.ref).sort())
  assert.equal(new Set(refs).size, 258)
  assert.deepEqual(productionRows(app.dir), before)
  assert.throws(() => evidencePage(read(16), branch, query), stale)
  assert.equal(evidencePage(read(16), branch, signed).total, 0)
  assert.throws(() => evidencePage(view, '另一分支', query), stale)
  assert.throws(() => evidencePage(ownerView(db, 7, { from: from + 1, asOf }), branch, query), stale)
  for (const change of [{ category: 'changes' as const }, { kind: undefined }, { status: '隔离' },
    { cursor: first.next + 'x' }, { cursor: '' }, { cursor: '../secret' }]) {
    assert.throws(() => evidencePage(view, branch, { ...query, ...change }), stale)
  }
  for (const change of [{ cycle: 42 }, { taskId: 42 }, { ownerAgentId: 42 }, { transferId: 42 }]) {
    assert.throws(() => evidencePage({ ...view, facts: { ...view.facts, ...change } }, branch, query), stale)
  }

  at(times[1])
  asOf = Date.parse(times[1])
  await post(restarted.url, { ...batch, watermark: 2, events: [{ ...expected[0], eventId: 'withdraw',
    at: asOf - 1, withdrawn: true, sequence: 2, ref: 'ledger:withdraw' }] })
  assert.throws(() => evidencePage(read(), branch, query), stale)
  const current = evidencePage(read(), branch, signed)
  assert.equal(current.total, 257)
  assert.equal(collect(read, { ...signed, category: 'changes' }, 259).at(-1), 'ledger:withdraw')
  for (const ownerAgentId of [2, 1]) {
    const revision = db.prepare('SELECT max(id) AS id FROM team_changes WHERE taskId=7').get()!.id
    await restarted.request('/tasks/7/team', { ownerAgentId, revision, participantIds: [] })
    const changed = read()
    assert.equal(changed.facts.ownerAgentId, ownerAgentId)
    assert.throws(() => evidencePage(changed, branch, { ...signed, cursor: current.readId }), stale)
    assert.throws(() => evidencePage(changed, branch, { ...signed, cursor: current.next }), stale)
  }
  assert.equal(requestCount(app.dir), 0)
})

test('同毫秒长中文凭据按 UTF-8 分页，原生证据只列定位字段', { timeout: 30000 }, async t => {
  const { app, post } = await replayLab()
  t.after(app.close)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const read = () => ownerView(db, 7, { from, asOf: cut + 1 })
  assert.equal(evidencePage(read(), branch, signed).coverage, 'missing')
  const events = Array.from({ length: 45 }, (_, i) => ({
    kind: '核'.repeat(48), status: '𠮷'.repeat(24), ref: '凭'.repeat(150) + i, eventId: `event-${i}`,
    taskId: 7, at: cut, sequence: 1, objectId: '标'.repeat(120) + i, revision: '版'.repeat(128),
  }))
  await post(app.url, { source: 'sample', projectId: 1, rootId: 7, watermark: 1, coverage: 'complete', events })
  for (const category of ['changes', 'receipts'] as const) {
    assert.deepEqual(collect(read, { category }, events.length).sort(), events.map(e => e.ref).sort())
  }
  const view = read()
  const run = view.facts.runs[0]
  run.executor = '私信正文'
  view.native.waiting = [{ taskId: 7, ref: 'board:10', text: '原始报错 /tmp/report' }]
  view.native.deliveries = [{ taskId: 7, cycle: 0, ref: 'run:abc', runId: 'abc', revision: '/tmp/report', agentId: 1,
    status: 'delivered', currentCycle: true, hasEvidence: true, reviewIds: [], at: times[0],
    actor: '私信正文', executor: '私信正文', candidateId: '/tmp/private' }]
  assert.deepEqual(collect(() => view, { category: 'waiting' }, 1), ['board:10'])
  assert.deepEqual(collect(() => view, { category: 'deliveries', status: 'delivered' }, 1), ['run:abc'])
  assert.deepEqual(collect(() => view, { category: 'runs', kind: 'internal', status: 'failed' }, 2),
    view.facts.runs.filter(r => r.mode === 'internal' && r.status === 'failed').map(r => `run:${r.runId}`))
  assert.equal(collect(() => view, { category: 'runs' }, 993).length, 993)
  view.native.waiting = Array.from({ length: 1000 }, (_, i) => ({ taskId: i + 8, ref: `board:${i + 1}`, text: '私信正文'.repeat(96) }))
  assert.deepEqual(collect(() => view, { category: 'waiting' }, 1000), view.native.waiting.map(w => w.ref))
  assert.equal(requestCount(app.dir), 0)
})
