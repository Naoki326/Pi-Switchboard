import { useState } from 'react'
import type { RunSummary, Task } from '../src/model.ts'
import { api } from './forms.tsx'
import { activeRuns, attempt, questionFor, runLabel, taskLink, transferFor } from './work.ts'

export function FeedbackContinuation({ task, run, started }: {
  task: Task; run: RunSummary; started?: (id: string) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const ownerChangeId = transferFor(task)?.id ?? null
  const changed = ownerChangeId !== run.feedback?.ownerChangeId
  const question = questionFor(task, run)
  if (!run.feedback || run.feedback.response || task.canceledAt || task.acceptedAt || task.cycle !== run.cycle ||
      activeRuns(task).length || task.runs.some(r => r.retryOf === run.id) || task.projectId !== run.sourceProjectId ||
      (changed ? !task.ownerAgentId : run.agentDeleted) || (question && (!question.answer || !changed))) return null
  if (run.promptDeliveryState !== 'received' && run.promptDeliveryState !== 'unsent') return <p>送达状态未知，请先核对会话与工具记录，不重复投递。</p>
  async function resume() {
    setBusy(true)
    fail('')
    try {
      const result = await api(`/runs/${run.id}/retry`, { requestId: `continue:${run.id}`, ownerChangeId })
      started?.(result.id)
    } catch (e) {
      fail(String(e))
      setBusy(false)
    }
  }
  return <div>
    <button disabled={busy} onClick={resume}>{changed ? `请${task.owner}核对并继续` : '核对并继续'}</button>
    {error && <p role="alert">{error}</p>}
  </div>
}

export function FeedbackHistory({ task, runs, close }: { task: Task; runs: RunSummary[]; close?: () => void }) {
  return <>{runs.map((run, index) => <div key={run.id}>
    {index > 0 && <a href={taskLink(task, run.id)} onClick={close}>
      {attempt(task, run.id)} · 负责人{run.feedback!.owner} · {run.executor} · {runLabel(task, run)}
    </a>}
    {index > 0 && (run.error || run.feedback!.gap) && <p>{run.error || run.feedback!.gap}</p>}
    {run.feedback!.confirmedActions && <p>已确认操作：{run.feedback!.confirmedActions}</p>}
    {run.recovery && <p>{run.recovery}</p>}
  </div>)}</>
}
