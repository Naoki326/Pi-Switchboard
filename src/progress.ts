import type { RunSummary, Task } from './model.ts'
import type { Dependency } from './dependencies.ts'
import { awaitingTeam } from './task-state.ts'
import { remainingItems } from './feedback-items.ts'

export const questionFor = (task: Task, run: RunSummary) =>
  task.board.find(e => e.kind === 'question' && e.runId === run.id)
export const deliveries = (task: Task) =>
  task.runs.filter(r => r.status === 'succeeded' && r.agentId && !r.nextStep && !questionFor(task, r) && (!r.feedback || r.feedback.response))
export const activeRuns = (task: Task) =>
  task.runs.filter(r => r.status === 'running' || awaitingTeam(task, r))

function waitingForTeam(task: Task, run: RunSummary) {
  const reports = task.reviews.filter(r => r.parentRunId === run.id)
  const letters = task.consultations.filter(m => m.runId === run.id)
  const names = [
    ...reports.filter(r => r.status === 'running').map(r => r.executor + (r.assignment ? ' 的调查' : ' 的复核')),
    ...letters.filter(m => ['running','queued'].includes(m.status)).map(m => m.toName + ' 的回信'),
  ]
  const failed = [...reports.filter(r => r.status === 'failed').map(r => r.executor),
    ...letters.filter(m => m.status === 'failed').map(m => m.toName)]
  const waiting = names.length ? `${run.executor} 正在等 ${names.join('、')}` : `${run.executor} 已收齐本轮回报`
  return failed.length ? `${waiting}（${failed.join('、')} 执行失败）` : waiting
}

function executing(task: Task, run: RunSummary) {
  if (awaitingTeam(task, run)) return `${waitingForTeam(task, run)}，收齐后由${run.executor}接续：${run.nextStep}`
  const pending = task.reviews.some(r => r.parentRunId === run.id && r.status === 'running') ||
    task.consultations.some(m => m.runId === run.id && ['running','queued'].includes(m.status))
  if (pending) return waitingForTeam(task, run)
  const step = task.dependencies?.find(p => p.target === task.id && p.attempts?.includes(run.id))
  return `${run.executor} 正在执行` + (step ? ` · ${step.step}：${step.action}` : '')
}

export const reopened = (task: Task) => !task.canceledAt && !task.acceptedAt && task.cycle > 0 && task.runs[0]?.cycle !== task.cycle
export const transferFor = (task: Task) => task.teamChanges.findLast(c => c.kind === 'transfer')
export function mayResume(task: Task, run: RunSummary) {
  return run.cycle === task.cycle && !run.agentDeleted && (!run.transferId || run.transferId === transferFor(task)?.id) &&
    !task.dependencies?.some(p => p.withdrawn && p.attempts?.includes(run.id))
}
export const waiting = (task: Task) =>
  task.acceptedAt || task.canceledAt ? [] : task.board.filter(e => e.kind === 'question' && !e.environmentResolvedAt && !e.continuationId &&
    (!e.answer || mayResume(task, task.runs.find(r => r.id === e.runId)!)))

export const pendingSteps = (task: Task) => (task.dependencies ?? []).filter(p => p.target === task.id && !p.withdrawn && !p.runId)
export function stepProgress(plan: Dependency) {
  if (plan.error) return `${plan.step} · 未派发，需重新安排`
  const missing = plan.inputs.filter(i => !i.matched).map(i => {
    if (i.kind === 'verification') {
      const check = i.checks?.at(-1)
      const status = !i.releaseId ? '待修复上线' : check?.releaseId === i.releaseId && !check.passed
        ? `已上线，仍受阻，下一步：${check.next}` : '已上线，待现场核查通过'
      return `#${i.source} ${i.condition}（${status}）`
    }
    const kind = i.kind === 'version' ? '代码版本' : i.kind === 'acceptance' ? '用户验收' : '交付'
    return `#${i.source} ${i.sourceStep ?? ''}${kind}${i.runId ? ' ' + i.runId.slice(0,8) : ''}${i.received ? '（已有回报，尚未满足）' : ''}`
  })
  return `${plan.step} · ${plan.cycle ? '相互等待' : '等'} ${missing.join('、')}，条件满足后由${plan.executor}接续：${plan.action}`
}

export const phases = ['待答复', '待复核', '可继续', '需跟进', '进行中', '待推进', '待委派', '已记录', '已验收', '已取消'] as const
// Only collaboration facts: never put raw errors, board text or private messages in a lookup.
export function progressOf(task: Task) {
  function state(phase: typeof phases[number], description: string) {
    return { phase, description }
  }
  if (task.canceledAt) return state('已取消', '不再推进，可查看历史或重新开启')
  if (task.acceptedAt) return state('已验收', '工作已验收')
  const questions = waiting(task)
  const open = questions.filter(q => !q.answer)
  const steps = pendingSteps(task)
  const active = activeRuns(task)
  const lines = [
    ...open.map(q => `${q.author} 提问 #${q.id}，等你答复`),
    ...active.map(r => executing(task,r)),
    ...task.reviews.filter(r => r.status === 'running' && !active.some(parent => parent.id === r.parentRunId))
      .map(r => `${r.executor} 正在复核`),
    ...steps.map(stepProgress),
  ]
  if (task.workflowStatus === 'approval') lines.push('工作流等待人工确认')
  if (task.workflowStatus === 'failed') lines.push('工作流执行失败，可查看原因并重试')
  if (!active.length && (task.workflowStatus === 'ready' || task.workflowStatus === 'running')) lines.push('工作流正在推进')
  if (lines.length) {
    const blocked = task.workflowStatus === 'failed' || steps.some(p => p.cycle || p.error)
    return state(open.length || task.workflowStatus === 'approval' ? '待答复' : blocked && !active.length ? '需跟进' : '进行中', lines.join('；'))
  }
  if (reopened(task)) return state('进行中', `已重新打开，仍由${task.owner}负责，尚未启动执行，下一步尚未安排`)
  const [last] = task.runs
  if (last?.rejectedAt) return state('需跟进', '交付已退回，尚未安排补充')
  if (last && deliveries(task).includes(last)) {
    const remaining = remainingItems(last).length
    return state('待复核', `${last.executor} 提交了第 ${task.runs.length} 次成果，待核对` + (remaining ? `，仍有 ${remaining} 项待补` : ''))
  }
  if (questions.length) return state('可继续', `你已答复 ${questions[0].author}，尚未继续`)
  if (last && last.status !== 'succeeded') {
    const status = { failed: '执行失败', interrupted: '已中断', stopped: '已停止', running: '执行中' }[last.status]
    return state('需跟进', `${last.executor} ${status}，下一步尚未安排`)
  }
  if (last?.feedback && !last.feedback.response) return state('待推进', `${task.owner} 跟进意见 · ${last.feedback.gap ?? '尚未交回回应成果'}`)
  if (task.ownerAgentId) return state('待推进', '下一步尚未安排')
  return state(task.projectId === null ? '已记录' : '待委派', '下一步尚未安排')
}
