import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import { receivedAttempt } from './run-context.ts'

type Prompt = Readonly<{ text: string; skill?: string }>

function installReceipts(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS run_input_receipts (
    runId TEXT PRIMARY KEY REFERENCES runs, sessionId TEXT NOT NULL, markerId TEXT NOT NULL,
    messageId TEXT NOT NULL, hash TEXT NOT NULL
  ) STRICT`)
}

// Inheriting a revision is broader than retrying an undelivered explicit invocation.
// Every hop back to the original choice must be an unambiguous, unspent retry.
export function pendingMethodRetry(db: DatabaseSync, id: string, originRunId: string) {
  installReceipts(db)
  return !!db.prepare(`WITH RECURSIVE retries(id) AS (
    SELECT id FROM runs WHERE id=:id AND retryOf IS NOT NULL AND status='running'
      AND revokedAt IS NULL AND promptDeliveryState='unsent'
    UNION SELECT p.id FROM retries JOIN runs r ON r.id=retries.id JOIN runs p ON p.id=r.retryOf
      WHERE r.parentRunId IS NULL AND r.resumedFrom IS NULL AND r.replyTo IS NULL AND r.question IS NULL
        AND r.taskId=p.taskId AND r.workRevision=p.workRevision AND r.agentId=p.agentId
        AND r.ownerChangeId IS p.ownerChangeId AND r.transferId IS p.transferId
        AND r.provider=p.provider AND r.model=p.model AND r.choice IS p.choice
        AND r.sourceRunId IS p.sourceRunId AND r.sessionFrom IS p.sessionFrom
        AND p.status IN ('failed','interrupted') AND p.revokedAt IS NULL
        AND p.promptDeliveryState='unsent' AND p.sessionLeaf IS NULL
        AND ((p.sessionId IS NULL AND p.file IS NULL
              AND NOT EXISTS (SELECT 1 FROM session_handoffs WHERE kind='run' AND owner=p.id))
          OR (p.status='failed' AND EXISTS (SELECT 1 FROM session_handoffs h
              WHERE h.kind='run' AND h.owner=p.id AND h.sessionId=p.sessionId AND h.file=p.file
                AND h.receipt IS NULL AND h.methodConfigRefused=1)))
        AND NOT EXISTS (SELECT 1 FROM runs other WHERE other.retryOf=p.id AND other.id<>r.id)
        AND NOT EXISTS (SELECT 1 FROM continuations WHERE runId=p.id AND state='withdrawn')
        AND NOT EXISTS (SELECT 1 FROM run_input_receipts WHERE runId=p.id)
        -- Admission can queue before a slot. Pi cannot dispatch without a persisted session claim.
        AND NOT EXISTS (SELECT 1 FROM outbound_attempts a WHERE a.kind='run' AND a.owner=p.id
          AND (a.state<>'cancelled' OR a.endedAt IS NULL OR a.sentAt IS NOT NULL
            OR a.status IS NOT NULL OR a.providerRef IS NOT NULL))
  ) SELECT 1 FROM retries WHERE id=:originRunId`).get({ id, originRunId })
}

// This proves input at the first model request. It never grants a session writer or a resume point.
export function recordWorkInput(db: DatabaseSync, id: string, sessionId: string,
  { markerId, hash, expected }: { markerId: string; hash: string; expected: Prompt },
  { entries, leafId, input }: { entries: SessionEntry[]; leafId: string | null; input: Prompt }) {
  const markerIndex = entries.findLastIndex(e => e.type === 'custom' && e.customType === 'switchboard.attempt')
  const marker = entries[markerIndex]
  const user = entries.at(-1)
  if (input.text !== expected.text || input.skill !== expected.skill ||
      !leafId || user?.id !== leafId || user.type !== 'message' || user.message.role !== 'user' ||
      marker?.type !== 'custom' || marker.id !== markerId || (marker.data as { hash: string }).hash !== hash ||
      entries.slice(markerIndex, -1).some(e => e.type === 'message' && e.message.role === 'user') ||
      !receivedAttempt(entries, id) ||
      entries.some((entry, i) => entry.parentId !== (entries[i - 1]?.id ?? null))) {
    throw Error('未核实本次工作原生输入')
  }
  db.exec('SAVEPOINT work_input')
  try {
    installReceipts(db)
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
  // Reclaim must return the very same native input, including the expanded body and attachments.
  const userIndex = entries.length - 1
  return (branch: SessionEntry[]) => isDeepStrictEqual(branch[markerIndex], marker) &&
    isDeepStrictEqual(branch[userIndex], user) && receivedAttempt(branch, id)
}
