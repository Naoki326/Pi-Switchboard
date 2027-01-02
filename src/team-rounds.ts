import type { DatabaseSync } from 'node:sqlite'
import { Role, TaskState, type Task } from '@a2a-js/sdk'
import { textPart } from './agent-messages.ts'

export function installRunMethods(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS run_methods (
    runId TEXT PRIMARY KEY REFERENCES runs, name TEXT NOT NULL, revision TEXT NOT NULL
  ) STRICT`)
}

// The host selects and verifies the package before scheduling. Never persist a mount path.
export function bindRunMethod(db: DatabaseSync, runId: string, choice: { name: string; revision: string }) {
  if (!choice.name.trim() || !/^[0-9a-f]{64}$/.test(choice.revision)) throw Error('请核对方法名称和修订')
  const bound = db.prepare(`INSERT INTO run_methods(runId,name,revision)
    SELECT id,?,? FROM runs WHERE id=? AND status='running' AND promptDeliveryState='unsent'
      AND sessionId IS NULL AND parentRunId IS NULL AND resumedFrom IS NULL AND retryOf IS NULL AND replyTo IS NULL
    ON CONFLICT(runId) DO NOTHING`).run(choice.name, choice.revision, runId)
  if (!bound.changes && !db.prepare('SELECT 1 FROM run_methods WHERE runId=? AND name=? AND revision=?')
    .get(runId, choice.name, choice.revision)) throw Error('只能在首次派发前绑定本次委托的方法，不能改换修订')
}

export function runMethod(db: DatabaseSync, runId: string) {
  // A prior delivery or session can be consulted by unrelated work. Only follow
  // the actual assignment, continuation, retry or answer within this term.
  const row = db.prepare(`WITH RECURSIVE lineage(id) AS (
    VALUES (:runId)
    UNION SELECT p.id FROM lineage l JOIN runs r ON r.id=l.id
      LEFT JOIN board q ON q.id=r.replyTo AND q.taskId=r.taskId AND q.kind='question'
      JOIN runs p ON p.id=coalesce(r.resumedFrom,r.retryOf,q.runId,
        CASE WHEN r.assignment IS NOT NULL THEN r.parentRunId END)
        AND p.taskId=r.taskId AND p.workRevision=r.workRevision AND p.ownerChangeId IS r.ownerChangeId
        AND (p.id=r.parentRunId OR p.agentId=r.agentId)
  ) SELECT m.*,r.parentRunId IS NOT NULL AND r.resumedFrom IS NULL AS worker
    FROM lineage l JOIN run_methods m ON m.runId=l.id JOIN runs r ON r.id=:runId`).get({ runId })
  if (!row) return
  return { choice: { name: String(row.name), revision: String(row.revision) },
    originRunId: String(row.runId), invoke: row.runId === runId, worker: !!row.worker }
}

// WorkSlots bounds live Runs and queued round mail. Also bound the number of
// reservations made before any of those jobs gets a slot, across sibling plans.
export const roundWidth = 8
const maxConcurrent = 12
const maxDepth = 4
const maxTotal = 64

export function checkRound(db: DatabaseSync, id: string, count: number) {
  if (count < 1 || count > roundWidth) throw Error(`每轮最多安排 ${roundWidth} 项分工`)
  // Member continuations keep their original parent. Only follow resumedFrom
  // and retryOf upward at the root; a new independent dispatch has a new budget.
  const budget = db.prepare(`WITH RECURSIVE ancestors(id,depth) AS (
    VALUES (:id,0)
    UNION ALL SELECT coalesce(r.parentRunId,r.resumedFrom,r.retryOf),a.depth+(r.parentRunId IS NOT NULL)
      FROM ancestors a JOIN runs r ON r.id=a.id
      WHERE coalesce(r.parentRunId,r.resumedFrom,r.retryOf) IS NOT NULL
  ), family(id) AS (
    SELECT a.id FROM ancestors a JOIN runs r ON r.id=a.id
      WHERE coalesce(r.parentRunId,r.resumedFrom,r.retryOf) IS NULL
    UNION SELECT r.id FROM family f JOIN runs r ON r.parentRunId=f.id AND r.sourceRunId IS NULL
    UNION SELECT r.id FROM family f JOIN runs r ON r.resumedFrom=f.id OR r.retryOf=f.id
  ) SELECT (SELECT max(depth) FROM ancestors) depth,
    (SELECT count(*) FROM runs WHERE id IN family AND status='running' AND id<>:id) +
    (SELECT count(*) FROM mail WHERE runId IN family AND status IN ('running','queued')) active,
    (SELECT count(*) FROM family) + (SELECT count(*) FROM mail WHERE runId IN family) +
    (SELECT count(*) FROM pending_rounds WHERE id IN family AND id<>:id) used`).get({ id })!
  if (Number(budget.depth) >= maxDepth) throw Error('已达内部协作深度上限，请直接回报')
  if (Number(budget.active) + count > maxConcurrent) throw Error('本次协作并发已满，请直接回报，不重复派发')
  // Reserve one return Run for this round, even if every branch fails.
  if (Number(budget.used) + count + 1 > maxTotal) throw Error('已达本次协作总量上限，请汇总已有结果')
}

export function finalReports(db: DatabaseSync, id: string) {
  // Exactly one tip per assignment, including failed/interrupted continuations.
  // A successful planner without a successor is waiting, not a report.
  const tips = db.prepare(`SELECT id,executor,assignment,status,access,revision,nextStep,endedAt,
      output AS answer,(SELECT inputTree FROM run_resources WHERE runId=r.id) AS inputTree
    FROM runs r WHERE parentRunId=? AND NOT EXISTS (SELECT 1 FROM runs n WHERE n.resumedFrom=r.id)
    ORDER BY r.rowid`).all(id)
  if (tips.some(r => r.status === 'running' || (r.status === 'succeeded' && r.nextStep !== null))) return
  // Stopping a nested wait revokes it immediately; its aborted jobs can still
  // be draining. Do not publish a terminal stop to the parent before they exit.
  if (tips.some(r => r.status === 'stopped' && r.nextStep !== null) && db.prepare(`WITH RECURSIVE branch(id) AS (
    SELECT id FROM runs WHERE parentRunId=:id UNION SELECT r.id FROM runs r JOIN branch b ON r.parentRunId=b.id
  ) SELECT 1 FROM runs WHERE id IN branch AND status='running'
    UNION ALL SELECT 1 FROM mail WHERE runId IN branch AND status IN ('running','queued') LIMIT 1`).get({ id })) return
  return tips.map(({ nextStep, endedAt, answer, ...report }) => {
    const taskId = String(report.id)
    const state = report.status === 'succeeded' ? TaskState.TASK_STATE_COMPLETED
      : report.status === 'stopped' ? TaskState.TASK_STATE_CANCELED : TaskState.TASK_STATE_FAILED
    const handback: Task = { id: taskId, contextId: id, history: [], metadata: undefined,
      status: { state, timestamp: endedAt == null ? undefined : String(endedAt),
        message: answer ? { taskId, contextId: id, messageId: taskId, parts: [textPart(String(answer))],
          role: Role.ROLE_AGENT, extensions: [], referenceTaskIds: [], metadata: undefined } : undefined },
      artifacts: state === TaskState.TASK_STATE_COMPLETED && report.access === 'develop' && typeof report.revision === 'string'
        ? [{ artifactId: report.revision, name: '候选代码树', description: '工作台内可核对的候选，不是正式交付',
          parts: [textPart(report.revision)], extensions: [], metadata: undefined }] : [],
    }
    return { ...report, id: taskId, access: report.access, status: report.status, handback }
  })
}
