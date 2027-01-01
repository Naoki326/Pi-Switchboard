import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { OwnerFacts } from './owner-facts.ts'
import type { Release, RunSummary, Task } from './model.ts'
import type { Dependency } from './dependencies.ts'
import { acceptanceDue, pendingSteps, progressOf, waiting } from './progress.ts'
import { awaitingTeam } from './task-state.ts'
import { isStage } from './delivery-facts.ts'
import { adoptionMetadata } from './adoptions.ts'

export interface OwnerStep {
  taskId: number
  text: string
  ref: string
}

interface Version {
  taskId: number
  cycle: number
  runId: string
  revision: string | null
  actor: string | null
  at: string | null
  ref: string
}

export interface OwnerDelivery extends Version {
  agentId: number
  executor: string
  status: 'delivered' | 'stage' | 'rejected'
  currentCycle: boolean
  hasEvidence: boolean
  reviewIds: number[]
  candidateId: string | null
}

export interface OwnerAdoption extends Version {
  reviewId: number
  childTaskId: number
  childCycle: number
  requirementId: string
  reviewerRunId: string | null
  status: 'full' | 'part'
}

export interface OwnerAcceptance extends Omit<Version, 'runId'> {
  id: number
  runId: string | null
  status: 'accepted' | 'historical'
}

export interface OwnerRelease extends Version {
  id: string
  status: Release['status']
  rollbackId: string | null
  serviceVersion: string | null
}

export interface OwnerOutcomes {
  phase: ReturnType<typeof progressOf>['phase']
  deliveries: OwnerDelivery[]
  adoptions: OwnerAdoption[]
  acceptances: OwnerAcceptance[]
  releases: OwnerRelease[]
  waiting: OwnerStep[]
  next: OwnerStep[]
}

// The UNIQUE(taskId, requestId) key identifies the same run as id and keeps
// delivery lookups on the task index already used to scan the group.
const attempts = `SELECT r.id,d.kind AS delivered,r.revision,json_extract(r.completion,'$.completedAt') AS completedAt,
    CASE WHEN r.rejectedAt<=:at THEN r.rejectedAt END AS rejectedAt,
    r.nextStep IS NOT NULL AS round,r.transferId,r.ownerChangeId,
    r.feedback IS NOT NULL AS feedback,json_type(r.feedback,'$.response') AS response,
    CASE WHEN r.feedback IS NOT NULL THEN
      (SELECT json_group_array(json_extract(value,'$.status')) FROM json_each(r.feedback,'$.response.items')) END AS items,
    s.state,a.deletedAt IS NOT NULL AS deleted,g.gaps AS documentGaps,
    (coalesce(json_array_length(o.basis,'$.gaps'),0) OR (d.kind='historical' AND json_array_length(d.fact,'$.gaps')>0)) AS gaps,
    json_extract(o.basis,'$.reviewIds') AS reviewIds,
    json_extract(o.basis,'$.candidateId') AS candidateId,
    octet_length(r.output)>0 OR EXISTS (SELECT 1 FROM artifacts f
      WHERE f.runId=r.id AND f.taskId=r.taskId AND f.cycle=r.cycle) AS hasMaterial
  FROM runs r LEFT JOIN delivery_submissions d ON d.runId=r.id
  LEFT JOIN supervised_runs s ON s.runId=r.id AND s.state NOT IN ('active','done','resumed')
  LEFT JOIN agents a ON a.id=r.agentId LEFT JOIN overall_deliveries o ON o.runId=r.id
  LEFT JOIN delivery_documentation g ON g.runId=r.id
  WHERE r.taskId IN (SELECT value FROM json_each(:ids)) AND r.startedAt<=:at ORDER BY r.rowid DESC`

function readTasks(db: DatabaseSync, facts: OwnerFacts, ids: string, at: string) {
  const scope = new Map(facts.tasks.map(t => [t.id, t]))
  const tasks = new Map<number, Task>()
  const separate = db.prepare('SELECT 1 FROM separate_acceptance WHERE taskId=? AND workRevision=?')
  for (const row of db.prepare(`SELECT t.id,t.projectId,CASE WHEN t.canceledAt<=:at THEN t.canceledAt END AS canceledAt,
      json_extract(w.state,'$.status') AS workflowStatus,
      CASE WHEN json_extract(w.state,'$.status')='ready' AND json_extract(w.state,'$.retryAt') IS NOT NULL
        THEN json_extract(w.state,'$.runId') END AS workflowRetryRunId,
      (SELECT min(a.cycle) FROM board b JOIN acceptances a ON a.id=b.acceptanceId
        WHERE b.taskId=t.id AND b.kind='decision' AND b.previousRevision IS NULL AND b.createdAt>:at) AS beforeReopen,
      (SELECT runId FROM board WHERE id=t.workRevision AND taskId=t.id AND createdAt<=:at AND previousRevision IS NOT NULL) AS startingRunId
    FROM tasks t LEFT JOIN workflow_tasks w ON w.taskId=t.id WHERE t.id IN (SELECT value FROM json_each(:ids))`).iterate({ ids, at })) {
    const id = Number(row.id)
    const task = scope.get(id)!
    // Only progressOf's inputs, never a full Task or a page payload.
    tasks.set(id, { id, projectId: row.projectId, ownerAgentId: task.ownerAgentId,
      cycle: row.beforeReopen ?? task.cycle, workRevision: row.beforeReopen ?? task.workRevision, startingRunId: row.startingRunId, canceledAt: row.canceledAt, workflowStatus: row.workflowStatus,
      workflowRetryRunId: row.workflowRetryRunId, separateAcceptance: !!separate.get(id, row.beforeReopen ?? task.workRevision),
      teamChanges: task.transferId ? [{ id: task.transferId, kind: 'transfer' }] : [],
      runs: [], reviews: [], board: [], consultations: [], dependencies: [] } as unknown as Task)
  }
  return tasks
}

function readRuns(db: DatabaseSync, facts: OwnerFacts, tasks: Map<number, Task>, ids: string, at: string) {
  const runs = new Map<string, OwnerFacts['runs'][number]>()
  for (const run of facts.runs) if (run.mode === 'direct') runs.set(run.runId, run)
  const deliveries: OwnerDelivery[] = []
  const statement = db.prepare(attempts)
  statement.setReturnArrays(true)
  const rows = statement.iterate({ ids, at }) as unknown as Iterable<SQLOutputValue[]>
  for (const [id, delivered, revision, completedAt, rejectedAt, round, transferId, ownerChangeId, feedback, response, items,
    state, deleted, documentGaps, gaps, reviewIds, candidateId, hasMaterial] of rows) {
    const fact = runs.get(String(id))
    if (!fact) continue
    const { taskId, cycle, runId, executor, agentId, status, endedAt, parentRunId, resumedFrom } = fact
    const task = tasks.get(taskId)!
    const currentCycle = fact.workRevision === task.workRevision
    if (currentCycle && typeof completedAt === 'string' && completedAt <= at) {
      task.closedAt = completedAt
      task.completion = { runId, completedAt } as Task['completion']
    }
    const run = { id: runId, taskId, cycle, workRevision: fact.workRevision, executor, agentId, status, endedAt, parentRunId, resumedFrom,
      submission: delivered ? { kind: delivered } : undefined,
      transferId, agentDeleted: !!deleted, rejectedAt, nextStep: round ? '接续' : null, documentGaps,
      overall: gaps ? { gaps: ['待补'] } : undefined,
      supervision: state && status !== 'running' ? { state, detail: '' } : undefined,
      feedback: feedback ? { ownerChangeId, response: response ? {
        items: JSON.parse(String(items)).map((status: string) => ({ status })) } : undefined } : undefined,
    } as RunSummary
    if (currentCycle) (parentRunId ? task.reviews : task.runs).push(run)
    if (!delivered || !agentId || status !== 'succeeded') continue
    deliveries.push({ taskId, cycle, runId, executor, agentId, actor: executor, at: endedAt, currentCycle,
      ref: `run:${runId}`, revision: revision as string | null,
      hasEvidence: !!(revision || candidateId || hasMaterial),
      reviewIds: reviewIds ? JSON.parse(String(reviewIds)) : [], candidateId: candidateId as string | null,
      status: rejectedAt ? 'rejected' : isStage(run) ? 'stage' : 'delivered' })
  }
  return deliveries.sort((a,b) => (b.at ?? '').localeCompare(a.at ?? ''))
}

function readSteps(db: DatabaseSync, tasks: Map<number, Task>, ids: string, at: string) {
  for (const row of db.prepare(`SELECT b.id,b.taskId,b.runId,b.author,b.agentId,substr(b.text,1,48) AS text,
      CASE WHEN b.answeredAt<=:at THEN 1 END AS answer,
      CASE WHEN b.environmentResolvedAt<=:at THEN b.environmentResolvedAt END AS environmentResolvedAt,
      c.id AS continuationId FROM board b
      LEFT JOIN runs c ON c.replyTo=b.id AND c.startedAt<=:at
      WHERE b.taskId IN (SELECT value FROM json_each(:ids)) AND b.kind='question' AND b.createdAt<=:at
      ORDER BY b.id`).iterate({ ids, at })) {
    const task = tasks.get(Number(row.taskId))!
    if (task.runs.some(r => r.id === row.runId)) task.board.push({ ...row, kind: 'question' } as Task['board'][number])
  }
  // Keep only condition kinds and match flags, not actions, evidence, or errors.
  const plans = db.prepare(`SELECT id,json_extract(plan,'$.target') AS target,json_extract(plan,'$.retryOf') AS retryOf,
      json_type(plan,'$.error') AS error,json_type(plan,'$.dispatchWithdrawn') AS dispatchWithdrawn,
      json_extract(plan,'$.agentId') AS agentId,runId,
      (SELECT json_group_array(json_object('source',json_extract(value,'$.source'),'kind',json_extract(value,'$.kind'),
        'matched',json_type(value,'$.matched'),'runId',json_extract(value,'$.runId'),'releaseId',json_extract(value,'$.releaseId')))
        FROM json_each(plan,'$.inputs')) AS inputs
    FROM task_dependencies WHERE (json_extract(plan,'$.target') IN (SELECT value FROM json_each(:ids)) OR
      (runId IS NULL AND EXISTS (SELECT 1 FROM json_each(plan,'$.inputs') i WHERE json_extract(i.value,'$.kind')='acceptance'
        AND json_extract(i.value,'$.source') IN (SELECT value FROM json_each(:ids)))))
      AND json_extract(plan,'$.createdAt')<=:at AND json_type(plan,'$.withdrawn') IS NULL ORDER BY id`).all({ ids, at })
  const replaced = new Set(plans.map(p => p.retryOf))
  for (const plan of plans) {
    if (replaced.has(plan.id) || plan.runId) continue
    const step = { ...plan, inputs: JSON.parse(String(plan.inputs)) } as unknown as Dependency
    tasks.get(step.target)?.dependencies!.push(step)
    for (const input of step.inputs) if (input.kind === 'acceptance') tasks.get(input.source)?.dependencies!.push(step)
  }
  const waits: OwnerStep[] = [], next: OwnerStep[] = []
  for (const task of tasks.values()) {
    if (task.canceledAt || task.closedAt) continue
    const taskId = task.id
    const due = acceptanceDue(task)
    if (due) waits.push({ taskId, ref: `run:${due.id}`, text: '按约定等待单独验收' })
    for (const q of waiting(task)) {
      if (!q.answer) {
        const signed = q.agentId && task.runs.some(r => r.id === q.runId && r.agentId === q.agentId)
        const topic = signed ? `，提问人：${q.author} · ${q.text}`.replace(/\s+/g, ' ').trim() : ''
        waits.push({ taskId, ref: `board:${q.id}`, text: `问题 #${q.id} 待答复${topic}` })
      }
    }
    for (const plan of pendingSteps(task)) {
      const ref = `dependency:${plan.id}`
      if (plan.error) {
        waits.push({ taskId, ref, text: '接续未派发，需重新安排' })
        continue
      }
      const missing = plan.inputs.filter(i => !i.matched).map(i => {
        const kind = { version: '代码版本', delivery: '交付', acceptance: '用户验收', selection: '你选定版本',
          verification: i.releaseId ? '现场核查通过' : '修复上线并通过核查' }[i.kind]
        return tasks.has(i.source) ? `#${i.source} ${kind}` : kind
      })
      if (missing.length) waits.push({ taskId, ref, text: `等${missing.join('、')}` })
      next.push({ taskId, ref, text: plan.dispatchWithdrawn ? '原派发已撤下，待现任负责人重新安排'
        : `条件满足后由成员 #${plan.agentId} ${plan.retryOf ? '重试' : '接续'}` })
    }
    for (const run of [...task.runs, ...task.reviews]) {
      const ref = `run:${run.id}`
      if (awaitingTeam(task, run)) {
        waits.push({ taskId, ref, text: '等待本轮回报' })
        next.push({ taskId, ref, text: `收齐后由${run.executor}接续` })
      } else if (run.id === task.workflowRetryRunId) {
        waits.push({ taskId, ref, text: '工作流等待自动重试' })
        next.push({ taskId, ref, text: '已安排自动重试' })
      } else if (run.supervision?.state === 'retry') {
        waits.push({ taskId, ref, text: '等待自动重试' })
        next.push({ taskId, ref, text: '已安排自动重试' })
      } else if (run.supervision?.state === 'waiting') {
        waits.push({ taskId, ref, text: '等待接续' })
      } else if (run === task.runs[0] && run.supervision?.state === 'blocked') {
        waits.push({ taskId, ref, text: '自动恢复受阻' })
      } else if (run === task.runs[0] && (run.status === 'failed' || run.status === 'interrupted' || run.rejectedAt)) {
        waits.push({ taskId, ref, text: run.rejectedAt ? '交付已退回' : run.status === 'failed' ? '执行失败，待跟进' : '执行中断，待跟进' })
      }
    }
    const workflow = task.workflowStatus
    if (workflow === 'approval' || workflow === 'paused' || workflow === 'failed') {
      waits.push({ taskId, ref: `workflow:${taskId}`, text: { approval: '工作流等待人工确认', paused: '工作流已暂停', failed: '工作流执行失败' }[workflow] })
    }
  }
  return { waiting: waits, next }
}

function read(db: DatabaseSync, facts: OwnerFacts, at: string): OwnerOutcomes {
  const ids = JSON.stringify(facts.tasks.map(t => t.id))
  const tasks = readTasks(db, facts, ids, at)
  const deliveries = readRuns(db, facts, tasks, ids, at)
  const acceptances: OwnerAcceptance[] = []
  for (const row of db.prepare(`SELECT id,taskId,cycle,runId,revision,actor,acceptedAt AS at FROM acceptances
    WHERE taskId IN (SELECT value FROM json_each(?)) AND acceptedAt<=? ORDER BY acceptedAt,id`).iterate(ids, at)) {
    const task = tasks.get(Number(row.taskId))!
    const current = !db.prepare(`SELECT 1 FROM board WHERE taskId=? AND kind='decision' AND createdAt<=?
      AND (acceptanceId=? OR (previousRevision IS NOT NULL AND createdAt>=?))`).get(row.taskId, at, row.id, row.at)
    if (current) task.closedAt = task.acceptedAt = String(row.at)
    acceptances.push({ ...row, status: current ? 'accepted' : 'historical', ref: `acceptance:${row.id}` } as OwnerAcceptance)
  }
  const releases = db.prepare(`SELECT a.id,r.taskId,r.cycle,a.runId,a.revision,a.status,a.rollbackId,a.updatedAt AS at,
      s.version AS serviceVersion,'release:'||a.id AS ref,NULL AS actor
    FROM runs r CROSS JOIN releases a ON a.runId=r.id
    LEFT JOIN service_switches s ON s.releaseId=a.id AND s.switchedAt<=:at AND a.status='succeeded'
    WHERE r.taskId IN (SELECT value FROM json_each(:ids)) AND a.updatedAt<=:at ORDER BY a.updatedAt,a.id`)
    .all({ ids, at }) as unknown as OwnerRelease[]
  const adoptions: OwnerAdoption[] = adoptionMetadata(db, facts.taskId, tasks.values(), at).map(r => ({
    reviewId: r.id, ref: `review:${r.id}`, taskId: r.parentTaskId, cycle: r.cycle, runId: r.runId,
    childTaskId: r.childTaskId, childCycle: r.childCycle, revision: r.revision, actor: r.reviewer,
    reviewerRunId: r.reviewerRunId, requirementId: r.requirementId!, at: r.createdAt, status: r.decision as 'full' | 'part',
  }))
  const steps = readSteps(db, tasks, ids, at)
  return { phase: progressOf(tasks.get(facts.taskId)!).phase, deliveries, adoptions, acceptances, releases, ...steps }
}

export function ownerOutcomes(db: DatabaseSync, facts: OwnerFacts, asOf: number): OwnerOutcomes {
  const standalone = !db.isTransaction
  if (standalone) db.exec('BEGIN')
  try {
    return read(db, facts, new Date(asOf).toISOString())
  } finally {
    if (standalone) db.exec('ROLLBACK')
  }
}
