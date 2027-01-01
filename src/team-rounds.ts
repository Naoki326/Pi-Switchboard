import type { DatabaseSync } from 'node:sqlite'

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
  const tips = db.prepare(`SELECT id,executor,assignment,status,access,revision,nextStep,
      (SELECT inputTree FROM run_resources WHERE runId=r.id) AS inputTree
    FROM runs r WHERE parentRunId=? AND NOT EXISTS (SELECT 1 FROM runs n WHERE n.resumedFrom=r.id)
    ORDER BY r.rowid`).all(id)
  if (tips.some(r => r.status === 'running' || (r.status === 'succeeded' && r.nextStep !== null))) return
  // Stopping a nested wait revokes it immediately; its aborted jobs can still
  // be draining. Do not publish a terminal stop to the parent before they exit.
  if (tips.some(r => r.status === 'stopped' && r.nextStep !== null) && db.prepare(`WITH RECURSIVE branch(id) AS (
    SELECT id FROM runs WHERE parentRunId=:id UNION SELECT r.id FROM runs r JOIN branch b ON r.parentRunId=b.id
  ) SELECT 1 FROM runs WHERE id IN branch AND status='running'
    UNION ALL SELECT 1 FROM mail WHERE runId IN branch AND status IN ('running','queued') LIMIT 1`).get({ id })) return
  return tips.map(({ nextStep, ...report }) => report)
}
