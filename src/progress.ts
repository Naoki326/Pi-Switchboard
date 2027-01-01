import type { RunQueue, RunSummary, Task } from './model.ts'
import type { Dependency } from './dependencies.ts'
import { awaitingTeam } from './task-state.ts'
import { deliveries, isStage } from './delivery-facts.ts'
import { remainingItems } from './feedback-items.ts'

export const activeRuns = (task: Task) =>
  task.runs.filter(r => r.status === 'running' || awaitingTeam(task, r))

export const queued = (run: RunQueue) => run.status === 'running' && !!(run.slot?.queued || run.modelQueued)
export const recovering = (run: RunSummary) => run.supervision?.state === 'retry' || run.supervision?.state === 'waiting'

export function awaitingChildren(task: Task, run: RunSummary) {
  return awaitingTeam(task, run) && !task.reviews.some(r => r.parentRunId === run.id) &&
    !task.consultations.some(m => m.runId === run.id)
}

const timestamp = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false })

export function slotProgress(run: RunSummary) {
  const slot = run.slot
  if (!slot || run.status !== 'running') return ''
  const position = queued(run) && slot.position != null ? `第 ${slot.position} 位 · ` : ''
  return `${position}工位占用 ${slot.busy}/${slot.limit} · 最近活动 ${timestamp(slot.lastProgressAt)}`
}

const supervisionLabels = { retry: '等待自动重试', blocked: '自动恢复受阻', waiting: '等待接续', resumed: '已自动接续' }
export function supervisionProgress(run: RunSummary) {
  const notice = run.supervision
  if (!notice) return ''
  // Only the public explanation from the supervisor, never the original failure or tool output.
  return [supervisionLabels[notice.state], notice.detail, notice.dueAt && `预计 ${timestamp(notice.dueAt)}`].filter(Boolean).join(' · ')
}

function waitingForTeam(task: Task, run: RunSummary) {
  const reports = task.reviews.filter(r => r.parentRunId === run.id)
  const letters = task.consultations.filter(m => m.runId === run.id)
  const names = [
    ...reports.filter(r => r.status === 'running' || recovering(r)).map(r => {
      const status = r.status === 'running' && r.slot ? (queued(r) ? '排队中' : '执行中') : ''
      const detail = [status, slotProgress(r), supervisionProgress(r)].filter(Boolean).join(' · ')
      return r.executor + (r.assignment ? ' 的调查' : ' 的复核') + (detail ? `（${detail}）` : '')
    }),
    ...letters.filter(m => ['running','queued'].includes(m.status)).map(m => m.toName + ' 的回信'),
  ]
  const failed = [...reports.filter(r => r.status === 'failed' && !r.supervision).map(r => r.executor),
    ...letters.filter(m => m.status === 'failed').map(m => m.toName)]
  const waiting = names.length ? `${run.executor} 正在等 ${names.join('、')}` : `${run.executor} 等待本轮接续`
  const issues = reports.filter(r => r.supervision?.state === 'blocked' && r.status !== 'running')
    .map(r => `${r.executor} ${supervisionProgress(r)}`)
  if (failed.length) issues.push(`${failed.join('、')} 执行失败`)
  return issues.length ? `${waiting}（${issues.join('；')}）` : waiting
}

function executing(task: Task, run: RunSummary) {
  if (awaitingChildren(task, run)) return `${run.executor} 等待子任务回报，下一步：${run.nextStep}`
  if (awaitingTeam(task, run)) return `${waitingForTeam(task, run)}，收齐后由${run.executor}接续：${run.nextStep}`
  const pending = task.reviews.some(r => r.parentRunId === run.id && (r.status === 'running' || recovering(r))) ||
    task.consultations.some(m => m.runId === run.id && ['running','queued'].includes(m.status))
  if (!queued(run) && pending) return waitingForTeam(task, run)
  const step = task.dependencies?.find(p => p.target === task.id && p.attempts?.includes(run.id))
  const previous = run.retryOf && task.runs.find(r => r.id === run.retryOf && r.supervision?.state === 'resumed')
  const action = run.modelQueued ? '等待模型来源 · 排队中' : queued(run) ? '排队中' : run.parentRunId && !run.assignment ? '正在复核' : '正在执行'
  return [previous && !run.supervision && supervisionProgress(previous), `${run.executor} ${action}`, step && `${step.step}：${step.action}`]
    .filter(Boolean).join(' · ')
}

export const reopened = (task: Task) => !task.canceledAt && !task.closedAt && !!task.startingRunId && task.runs[0]?.workRevision !== task.workRevision
export const transferFor = (task: Task) => task.teamChanges.findLast(c => c.kind === 'transfer')
export function mayResume(task: Task, run: RunSummary) {
  const transferId = transferFor(task)?.id ?? null
  return run.workRevision === task.workRevision && !run.agentDeleted && (!run.transferId || run.transferId === transferId) &&
    (!run.feedback || run.feedback.ownerChangeId === transferId) &&
    !task.dependencies?.some(p => p.withdrawn && p.attempts?.includes(run.id))
}
export const waiting = (task: Task) =>
  task.closedAt || task.canceledAt ? [] : task.board.filter(e => e.kind === 'question' && !e.environmentResolvedAt && !e.continuationId &&
    (!e.answer || mayResume(task, task.runs.find(r => r.id === e.runId)!)))

export const pendingSteps = (task: Task) => (task.dependencies ?? []).filter(p => p.target === task.id && !p.withdrawn && !p.runId)
export function acceptanceDue(task: Task) {
  const inputs = task.dependencies?.filter(p => !p.withdrawn && !p.runId && !p.error)
    .flatMap(p => p.inputs.filter(i => i.kind === 'acceptance' && i.source === task.id && !i.matched))
  if (!task.separateAcceptance && !inputs?.length) return
  return deliveries(task).find(r => r.workRevision === task.workRevision && !r.rejectedAt && !isStage(r) &&
    (task.separateAcceptance || inputs?.some(i => !i.runId || i.runId === r.id)))
}
export function stepProgress(plan: Dependency) {
  if (plan.error) return `${plan.step} · 未派发，需重新安排`
  if (plan.dispatchWithdrawn) return `${plan.step} · 原派发已撤下，仍按约定等待选样或验收`
  const missing = plan.inputs.filter(i => !i.matched).map(i => {
    if (i.kind === 'verification') {
      const check = i.checks?.at(-1)
      const status = !i.releaseId ? '待修复上线' : check?.releaseId === i.releaseId && !check.passed
        ? `已上线，仍受阻，下一步：${check.next}` : '已上线，待现场核查通过'
      return `#${i.source} ${i.condition}（${status}）`
    }
    const kind = i.kind === 'selection' ? '你选定版本' : i.kind === 'version' ? '代码版本' : i.kind === 'acceptance' ? '用户验收' : '交付'
    return `#${i.source} ${i.sourceStep ?? ''}${kind}${i.runId ? ' ' + i.runId.slice(0,8) : ''}${i.received ? '（已有回报，尚未满足）' : ''}`
  })
  return `${plan.step} · ${plan.cycle ? '相互等待' : '等'} ${missing.join('、')}，条件满足后由${plan.executor}接续：${plan.action}`
}

export const phases = ['待答复', '待你选择', '已交回', '可继续', '需跟进', '进行中', '待推进', '待委派', '已记录', '已验收', '已完成', '已取消'] as const
// Only collaboration facts: never put raw errors, board text or private messages in a lookup.
export function progressOf(task: Task) {
  function state(phase: typeof phases[number], description: string) {
    return { phase, description }
  }
  if (task.canceledAt) return state('已取消', '不再推进，可查看历史或重新开启')
  if (task.completion) return state('已完成', `${task.owner} 已核对并完成，交付 ${task.completion.runId}`)
  if (task.acceptedAt) return state('已验收', '工作已验收')
  const questions = waiting(task)
  const open = questions.filter(q => !q.answer)
  const steps = pendingSteps(task)
  const choice = steps.find(p => !p.error && p.inputs.some(i => i.kind === 'selection' && !i.selection && !i.matched))
  if (choice && !open.length) return state('待你选择', `请为「${choice.step}」选定交付版本，其他步骤可独立推进`)
  const active = activeRuns(task)
  const [last] = task.runs
  const supervised = last?.supervision && last.workRevision === task.workRevision && last.status !== 'succeeded' && last.status !== 'running'
  const reviews = task.reviews.filter(r => r.status === 'running' && !active.some(parent => parent.id === r.parentRunId))
  const lines = [
    ...open.map(q => `${q.author} 提问 #${q.id}，等你答复`),
    ...[...active, ...reviews].map(r => [executing(task, r), slotProgress(r), supervisionProgress(r)].filter(Boolean).join(' · ')),
    ...(supervised ? [`${last.executor} ${supervisionProgress(last)}`] : []),
    ...steps.map(stepProgress),
  ]
  if (task.workflowStatus === 'approval') lines.push('工作流等待人工确认')
  if (task.workflowStatus === 'paused') lines.push('工作流已暂停，可手动继续')
  if (task.workflowStatus === 'failed') lines.push('工作流执行失败，可查看原因并重试')
  const awaitingDispatch = task.workflowStatus === 'ready' && !active.length && !reviews.length
  if (awaitingDispatch) lines.push('工作流等待派发')
  if (!active.length && task.workflowStatus === 'running') lines.push('工作流正在推进')
  if (lines.length) {
    const blocked = task.workflowStatus === 'failed' || task.workflowStatus === 'paused' || steps.some(p => p.cycle || p.error) ||
      (supervised && last.supervision?.state === 'blocked' && !reviews.length)
    const phase = open.length || task.workflowStatus === 'approval' ? '待答复' : blocked && !active.length ? '需跟进'
      : awaitingDispatch ? '待推进' : '进行中'
    return state(phase, lines.join('；'))
  }
  if (reopened(task)) return state('进行中', `已重新打开，仍由${task.owner}负责，尚未启动执行，下一步尚未安排`)
  if (acceptanceDue(task)) return state('待你选择', '按约定等待单独验收')
  if (last?.rejectedAt) return state('需跟进', '交付已退回，尚未安排补充')
  if (last && deliveries(task).includes(last)) {
    const remaining = remainingItems(last).length
    if (isStage(last)) return state('需跟进', `${last.executor} 提交了阶段稿，${remaining ? `仍有 ${remaining} 项待补` : '仍有缺口'}`)
    return state('已交回', last.submission?.kind === 'historical' ? '历史交付，按原约定保留，未自动完成' : `${last.executor} 已交回成果，待负责人核对整体结果`)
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
