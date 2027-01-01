import type { DatabaseSync } from 'node:sqlite'
import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import { receivedAttempt } from './run-context.ts'

// This proves input at the first model request. It never grants a session writer or a resume point.
export function recordWorkInput(db: DatabaseSync, id: string, sessionId: string, markerId: string, hash: string,
  { entries, leafId }: { entries: SessionEntry[]; leafId: string | null }) {
  const markerIndex = entries.findLastIndex(e => e.type === 'custom' && e.customType === 'switchboard.attempt')
  const marker = entries[markerIndex]
  const user = entries.at(-1)
  if (!leafId || user?.id !== leafId || user.type !== 'message' || user.message.role !== 'user' ||
      marker?.type !== 'custom' || marker.id !== markerId || (marker.data as { hash: string }).hash !== hash ||
      entries.slice(markerIndex, -1).some(e => e.type === 'message' && e.message.role === 'user') ||
      !receivedAttempt(entries, id) ||
      entries.some((entry, i) => entry.parentId !== (entries[i - 1]?.id ?? null))) {
    throw Error('未核实本次工作原生输入')
  }
  db.exec('SAVEPOINT work_input')
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS run_input_receipts (
      runId TEXT PRIMARY KEY REFERENCES runs, sessionId TEXT NOT NULL, markerId TEXT NOT NULL,
      messageId TEXT NOT NULL, hash TEXT NOT NULL
    ) STRICT`)
    const saved = db.prepare(`UPDATE runs SET promptDeliveryState='received' WHERE id=? AND sessionId=?
      AND status='running' AND promptDeliveryState='unknown' AND sessionLeaf IS NULL`).run(id, sessionId)
    if (!saved.changes) throw Error('工作投递状态已变化')
    db.prepare('INSERT INTO run_input_receipts(runId,sessionId,markerId,messageId,hash) VALUES(?,?,?,?,?)')
      .run(id, sessionId, markerId, leafId, hash)
    db.exec('RELEASE work_input')
  } catch (error) {
    db.exec('ROLLBACK TO work_input; RELEASE work_input')
    throw error
  }
}
