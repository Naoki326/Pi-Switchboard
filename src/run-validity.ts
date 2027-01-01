import type { DatabaseSync } from 'node:sqlite'
import type { mountDependencies } from './dependencies.ts'
import { verifyInputRoot } from './project-resources.ts'
import type { Requirement, requirements } from './requirements.ts'

export class RequirementsChanged extends Error {}

// For runs AS r. Only startRun records direct provenance. A round or a resumed
// job can also have an assignment, but cannot carry it across a transfer.
export const directDelegation = `(
  r.revokedAt IS NULL AND r.transferId IS NULL AND r.parentRunId IS NULL AND r.autonomous=0
  AND r.feedback IS NULL AND r.retryOf IS NULL AND r.replyTo IS NULL AND r.resumedFrom IS NULL
  AND json_type(r.intent,'$.decisions')='text'
  AND ((json_extract(r.intent,'$.direct')='task' AND r.assignment IS NULL)
    OR (json_extract(r.intent,'$.direct')='delegate' AND length(trim(r.assignment))>0))
  AND (r.ownerChangeId IS NULL OR EXISTS (SELECT 1 FROM team_changes c
    WHERE c.id=r.ownerChangeId AND c.taskId=r.taskId AND c.kind='transfer'))
  AND NOT EXISTS (SELECT 1 FROM continuations WHERE runId=r.id)
  AND NOT EXISTS (SELECT 1 FROM internal_runs WHERE runId=r.id)
)`

export function decisionStamp(items: Requirement[]) {
  return items.map(item => `${item.key}@${item.decision}`).sort().join(',')
}

export function runValidity(db: DatabaseSync, needs: ReturnType<typeof requirements>, dependencies: ReturnType<typeof mountDependencies>) {
  const current = db.prepare(`SELECT r.taskId,r.status,r.revokedAt,r.cwd,r.transferId,r.parentRunId,r.assignment,
      json_extract(r.intent,'$.decisions') AS decisions, t.canceledAt, t.closedAt IS NOT NULL OR t.workRevision<>r.workRevision AS expired,
      b.projectId IS NOT t.projectId AS relocated, b.runId AS pinned,
      (SELECT max(id) FROM team_changes WHERE taskId=t.id AND kind='transfer') AS owner
    FROM runs r JOIN tasks t ON t.id=r.taskId LEFT JOIN run_resources b ON b.runId=r.id WHERE r.id=?`)
  const dependency = db.prepare(`SELECT p.id,p.runId FROM dependency_runs d
    JOIN task_dependencies p ON p.id=d.planId WHERE d.runId=?`)
  const waiting = db.prepare('SELECT 1 FROM pending_rounds WHERE id=?')
  function assertDecisions(taskId: number, stamp: unknown) {
    if (stamp !== decisionStamp(needs.read(taskId))) throw new RequirementsChanged('现行要求已变化，原安排失效，请按新决定重新安排')
  }
  function assertRunCurrent(id: string, consultation = false, evidence = false) {
    const row = current.get(id)
    if (!row || row.revokedAt || row.canceledAt || row.expired ||
        (row.status !== 'running' && !(consultation && waiting.get(id)))) throw Error('原安排已停止或失效')
    if (row.transferId && row.transferId !== row.owner) throw Error('负责人已变更，原安排失效')
    if (row.parentRunId && row.assignment && !waiting.get(row.parentRunId)) throw Error('原分工已撤下')
    if (row.pinned) {
      if (row.relocated) throw Error('项目已变化，原安排失效')
      if (row.cwd) verifyInputRoot(db, id, String(row.cwd))
      if (!evidence) assertDecisions(Number(row.taskId), row.decisions)
    }
    const plan = dependency.get(id)
    if (plan) dependencies.requireInputs(Number(plan.id), String(plan.runId))
  }
  return { assertDecisions, assertRunCurrent }
}
