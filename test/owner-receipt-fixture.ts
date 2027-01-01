import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { OutcomeBatch, OutcomeEvent } from '../src/outcome-receipts.ts'
import { launch, temporaryRoot } from './fixture.ts'
import { times } from './owner-dialog.ts'
import { ownerRunId, readOwnerReplay, seedOwner } from './owner-fixture.ts'

export function replayBatch(supplement: boolean): OutcomeBatch {
  const { root, events, cut } = readOwnerReplay()
  const facts: OutcomeEvent[] = []
  for (const e of events) {
    if (e.kind === 'note' || e.kind === 'run') continue
    const item = { eventId: `event-${facts.length}`, taskId: e.task, objectId: e.key, revision: 'r1',
      at: e.t, ref: e.ref, sequence: 1 }
    switch (e.kind) {
      case 'editorial':
        facts.push(e.value === 'signed'
          ? { ...item, kind: '编审', status: '通过', runId: ownerRunId(e.run), group: supplement ? '编审线' : undefined }
          : { ...item, kind: '编审', status: '隔离', exception: true,
            successfulAttempts: supplement && e.key === '303' ? 3 : undefined })
        break
      case 'selection': facts.push({ ...item, kind: '第56项布局', status: '采纳' }); break
      case 'voice': facts.push({ ...item, kind: '配音', status: '交件' }); break
      case 'technical': facts.push({ ...item, kind: '技术接入', status: '接入', position: Number(e.key) }); break
      case 'receipt': facts.push({ ...item, kind: '工位', status: '回件', runId: ownerRunId(e.key), batch: e.ref.split('/')[0].slice(8) }); break
      case 'hold': facts.push({ ...item, kind: '工位', status: e.value === 'unclaimed' ? '未占用' : '已占用但结果未知',
        exception: true, runId: ownerRunId(e.run), batch: 'r3' }); break
    }
  }
  if (supplement) {
    const dir = process.env.OWNER_REPLAY
    const capacity = dir ? JSON.parse(readFileSync(join(dir, 'audit.json'), 'utf8')).capacity : 62
    assert.equal(capacity, 62)
    // Test-only version bindings. The frozen stream alone has neither a capacity nor a chain anchor.
    const basis = { at: cut - 1, revision: 'r1', sequence: 1, status: '范围' }
    facts.push({ ...basis, eventId: 'capacity', objectId: 'capacity', taskId: 16, kind: '第56项布局', ref: 'audit:capacity', capacity },
      { ...basis, eventId: 'anchor', objectId: 'anchor', taskId: 15, kind: '技术接入', ref: 'sample:anchor', start: 48 })
  }
  return { source: 'sample', projectId: 1, rootId: root, watermark: 1, coverage: 'partial', events: facts }
}

export function receiptSource(dir: string, rootId: number, projectId: number | null) {
  const secret = randomBytes(32).toString('hex')
  writeFileSync(join(dir, 'outcome-sources.json'), JSON.stringify([{ source: 'sample', rootId, projectId, secret }]), { mode: 0o600 })
  return async (url: string, batch: OutcomeBatch) => {
    const response = await fetch(`${url}/api/outcome-receipts`, { method: 'POST', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` }, body: JSON.stringify(batch) })
    const text = await response.text()
    assert.ok(response.ok, text)
    return JSON.parse(text)
  }
}

export async function replayLab() {
  const dir = temporaryRoot('owner-replay-')
  const at = (time: string) => writeFileSync(join(dir, 'clock.txt'), time)
  at(times[0])
  const post = receiptSource(dir, 7, 1)
  const start = () => launch(dir, { preload: new URL('./owner-clock.mjs', import.meta.url) })
  const app = await start()
  try { seedOwner(dir) } catch (e) { await app.close(); throw e }
  return { app, at, post, start }
}
