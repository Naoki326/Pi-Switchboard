import type { RunSummary, Task } from './model.ts'

export function awaitingTeam(task: Task, run: RunSummary) {
  const siblings = run.parentRunId ? task.reviews : task.runs
  return !!run.nextStep && run.status === 'succeeded' && !siblings.some(next => next.resumedFrom === run.id)
}

export function canCancelTask(task: Task) {
  return !task.canceledAt
}

// 是否列入「需跟进」与用户能否取消工作无关。
export function needsFollowUp(task: Task) {
  if (task.closedAt || task.canceledAt || task.runs.some(r => r.status === 'running' || awaitingTeam(task, r)) ||
      task.reviews.some(r => r.status === 'running')) return false
  if (task.workflowStatus === 'failed') return true
  if (task.workflowStatus && ['ready', 'running', 'approval'].includes(task.workflowStatus)) return false
  const [last] = task.runs
  return !!last && last.workRevision === task.workRevision && (!!last.rejectedAt || ['failed', 'stopped', 'interrupted'].includes(last.status))
}

export function cancellationTarget(task: Task) {
  return { completionRunId: task.completion?.runId ?? null, workRevision: task.workRevision ?? 0, acceptedAt: task.acceptedAt, latestRunId: task.runs[0]?.id ?? null, lastEntryId: task.board.at(-1)?.id ?? null }
}
