import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import type { Submission } from '../src/submissions.ts'

// The fixture names the deliveries visible before upgrade. A real old board still owns its view.
export function historicalDeliveries(db: DatabaseSync, ids: string[]) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='delivery_submissions'").get()) {
    const visible = db.prepare('SELECT 1 FROM deliveries WHERE id=?')
    for (const id of ids) assert.ok(visible.get(id), id)
    return
  }
  const read = db.prepare('SELECT executor,agentId,ownerChangeId,revision FROM runs WHERE id=?')
  const insert = db.prepare('INSERT INTO delivery_submissions(runId,fact) VALUES (?,?)')
  for (const id of ids) {
    const run = read.get(id)!
    const fact: Submission = {
      id: crypto.randomUUID(), kind: 'historical', submitter: String(run.executor),
      agentId: run.agentId as number | null, ownerChangeId: run.ownerChangeId as number | null,
      taskRevision: null, requirements: [], versions: run.revision ? { tree: String(run.revision) } : {},
      verification: [], gaps: [],
    }
    insert.run(id, JSON.stringify(fact))
  }
}
