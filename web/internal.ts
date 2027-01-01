import type { RunSummary, Task } from '../src/model.ts'
import { queued, recovering } from '../src/progress.ts'

// Only executions form a tree. A desk URL always selects a top-level run.
export function executionRoot(task: Task, id: string) {
  const seen = new Set<string>()
  while (!seen.has(id)) {
    seen.add(id)
    const parent = task.reviews.find(r => r.id === id)?.parentRunId
    if (!parent) return id
    id = parent
  }
  return task.runs[0]?.id
}

export function historyProjects(tasks: Task[]) {
  const history = new Set<number>()
  const other = new Set<number>()
  for (const task of tasks) {
    if (task.projectId === null) continue
    const group = task.archivedAt && task.internalOf != null ? history : other
    group.add(task.projectId)
  }
  for (const id of other) history.delete(id)
  return history
}

export const isActiveStation = (r: NonNullable<Task['internal']>[number]) =>
  r.sourceTaskId == null && ['running', 'queued', 'waiting'].includes(r.status)

export const hasActiveStation = (task: Task) => task.internal?.some(isActiveStation)

export const executionLabels = new Map([['running', '执行中'], ['queued', '排队中'], ['waiting', '等待中'], ['succeeded', '已回报'],
  ['failed', '执行失败'], ['stopped', '已停止'], ['interrupted', '已中断']])

function executionState(run: RunSummary) {
  return queued(run) ? 'queued' : recovering(run) ? 'waiting' : run.status
}

export function internalProgress(tasks: Task[]) {
  const counts = new Map<string, number>()
  let total = 0
  function add(status: string) {
    total++
    counts.set(status, (counts.get(status) ?? 0) + 1)
  }
  for (const task of tasks) {
    for (const r of task.reviews) add(executionState(r))
    for (const r of task.internal ?? []) add(queued(r) ? 'queued' : r.status)
  }
  if (!total) return ''
  return `内部执行 · ${total} 次 · ` + [...counts].map(([status, n]) => `${n} ${executionLabels.get(status) ?? status}`).join(' · ')
}
