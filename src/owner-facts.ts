import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { RunSummary } from './model.ts'

type Status = RunSummary['status']
type TaskFact = {
  id: number
  cycle: number
  workRevision: number
  goal: string
  ownerAgentId: number | null
  transferId: number | null
  createdAt: string
}
type RunFact = Pick<RunSummary, 'taskId' | 'cycle' | 'agentId' | 'executor' | 'status' | 'parentRunId' | 'resumedFrom' | 'endedAt'> & {
  runId: string
  workRevision: number
  sourceTaskId: number
  mode: 'direct' | 'history' | 'internal'
  internalSeq: number | null
  origin?: string
  handback?: string
  delegatedByAgentId: number | null
  retryOf: string | null
  startedAt: string | null
  timeIssue: 'start-unverified' | 'end-missing' | null
}

export interface OwnerFacts extends Omit<TaskFact, 'id'> {
  taskId: number
  tasks: TaskFact[]
  runs: RunFact[]
  counts: { total: number; selfSuccess: number; byStatus: Record<Status, number> }
}

const scope = `SELECT t.id, t.cycle, t.createdAt, c.agentId, c.id AS transferId,
    coalesce((SELECT b.previousRevision FROM board b WHERE b.taskId=t.id AND b.createdAt>:at
      AND b.previousRevision IS NOT NULL ORDER BY b.id LIMIT 1), t.workRevision) AS workRevision,
    coalesce((SELECT x.replacement FROM requirement_changes x JOIN board b ON b.id=x.decision
      WHERE x.item=t.id||':0' AND b.taskId=t.id AND b.createdAt<=:at ORDER BY x.decision DESC LIMIT 1), t.goal) AS goal
  FROM tasks t LEFT JOIN team_changes c ON c.id=(SELECT id FROM team_changes
    WHERE taskId=t.id AND kind='transfer' AND createdAt<=:at ORDER BY id DESC LIMIT 1)
  WHERE (t.id=:id OR t.parentTaskId=:id) AND t.createdAt<=:at
    AND t.projectId IS (SELECT projectId FROM tasks WHERE id=:id)
  ORDER BY t.id=:id DESC, t.id`

// The two indexed paths select the same runs row at most once, even if its old
// task is still in scope. History has no move timestamp: use today's grouping.
const attempts = `WITH scope(id) AS (SELECT value FROM json_each(:ids))
  SELECT r.id, r.taskId, r.cycle, r.workRevision, r.agentId, r.executor, r.startedAt, r.endedAt, r.status,
    r.parentRunId, r.resumedFrom, r.retryOf, h.target, i.seq, substr(i.origin,1,64) AS origin, p.agentId AS delegatedByAgentId,
    CASE WHEN r.parentRunId IS NOT NULL OR i.seq IS NOT NULL OR h.target IS NOT NULL THEN
      (SELECT digest FROM artifacts a WHERE a.runId=r.id AND a.taskId=r.taskId AND a.cycle=r.cycle) END AS handback
  FROM runs r
  LEFT JOIN internal_history h ON h.runId=r.id AND h.sourceId=r.taskId
  LEFT JOIN internal_runs i ON i.runId=r.id
  LEFT JOIN runs p ON p.id=r.parentRunId AND p.taskId=r.taskId AND r.assignment IS NOT NULL
    AND r.sourceRunId IS NULL AND r.retryOf IS NULL AND r.resumedFrom IS NULL
  WHERE (r.taskId IN scope OR r.id IN (SELECT runId FROM internal_history WHERE target IN scope))
    AND coalesce(h.target,r.taskId) IN scope AND r.startedAt<=:at
  ORDER BY r.startedAt, r.id`

function nullableId(value: SQLOutputValue) {
  return value === null ? null : Number(value)
}

function runFact(row: SQLOutputValue[], at: string): RunFact {
  const [id, taskId, cycle, workRevision, agentId, executor, start, finish, recordedStatus, parentRunId, resumedFrom,
    retryOf, target, seq, origin, delegatedByAgentId, handback] = row
  const startedAt = start ? String(start) : null
  const end = finish ? String(finish) : null
  const pending = end !== null && end > at
  const status = pending ? 'running' : recordedStatus
  if (status !== 'succeeded' && status !== 'failed' && status !== 'stopped' && status !== 'interrupted' && status !== 'running') {
    throw Error('未知执行状态')
  }
  return {
    runId: String(id), sourceTaskId: Number(taskId), taskId: Number(target ?? taskId),
    cycle: Number(cycle), workRevision: Number(workRevision), agentId: nullableId(agentId), executor: String(executor), status,
    mode: target !== null ? 'history' : seq !== null ? 'internal' : 'direct', internalSeq: nullableId(seq),
    ...(origin ? { origin: String(origin) } : {}),
    ...(status === 'succeeded' && handback ? { handback: String(handback) } : {}),
    parentRunId: parentRunId === null ? null : String(parentRunId), delegatedByAgentId: nullableId(delegatedByAgentId),
    retryOf: retryOf === null ? null : String(retryOf), resumedFrom: resumedFrom === null ? null : String(resumedFrom),
    startedAt, endedAt: pending ? null : end,
    // Imported records may repeat the only known instant in both columns.
    timeIssue: !end && status !== 'running' ? 'end-missing' : !startedAt || startedAt === end ? 'start-unverified' : null,
  }
}

// Task links and local cycle numbers describe the current scope. A historical
// run keeps its source cycle, not the target's cycle at the time of this read.
export function ownerFacts(db: DatabaseSync, taskId: number, asOf = Date.now()): OwnerFacts {
  const at = new Date(asOf).toISOString()
  const standalone = !db.isTransaction
  if (standalone) db.exec('BEGIN')
  try {
    const tasks = db.prepare(scope).all({ id: taskId, at }).map(row => ({
      id: Number(row.id), cycle: Number(row.cycle), workRevision: Number(row.workRevision), goal: String(row.goal), createdAt: String(row.createdAt),
      ownerAgentId: nullableId(row.agentId), transferId: nullableId(row.transferId),
    }))
    if (tasks[0]?.id !== taskId) throw Error('找不到工作 #' + taskId)
    const { ownerAgentId, transferId, cycle, workRevision, createdAt, goal } = tasks[0]
    const byStatus = { running: 0, succeeded: 0, failed: 0, stopped: 0, interrupted: 0 }
    let selfSuccess = 0
    const ids = JSON.stringify(tasks.map(task => task.id))
    const runs: RunFact[] = []
    const statement = db.prepare(attempts)
    statement.setReturnArrays(true)
    for (const row of statement.iterate({ ids, at }) as unknown as Iterable<SQLOutputValue[]>) {
      const run = runFact(row, at)
      runs.push(run)
      byStatus[run.status]++
      if (ownerAgentId !== null && run.agentId === ownerAgentId && run.status === 'succeeded') selfSuccess++
    }
    return { taskId, ownerAgentId, transferId, cycle, workRevision, createdAt, goal, tasks, runs,
      counts: { total: runs.length, selfSuccess, byStatus } }
  } finally {
    if (standalone) db.exec('ROLLBACK')
  }
}
