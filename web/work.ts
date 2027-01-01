import type { RunQueue, RunSummary, Task } from '../src/model.ts'
import type { Mail } from '../src/mail.ts'
import type { Investment } from '../src/investment.ts'
import { executionRoot, isActiveStation } from './internal.ts'
import { isAdopted } from '../src/adoption-state.ts'
import { awaitingTeam } from '../src/task-state.ts'
import { deliveries, isStage, questionFor } from '../src/delivery-facts.ts'
import { awaitingChildren, pendingSteps, phases, progressOf, queued, supervisionProgress } from '../src/progress.ts'
export { awaitingTeam, deliveries, phases, questionFor }
export { activeRuns, reopened, transferFor, mayResume, waiting } from '../src/progress.ts'

export const historyPreviewSize = 5
export const time = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false })
export function taskLink(task: Task, runId?: string) {
  const id = runId && executionRoot(task, runId)
  return `#desk/${task.id}` + (id ? '/' + id : '')
}
export function attempt(task: Task, id: string) {
  const root = executionRoot(task, id)
  const index = task.runs.findIndex(r => r.id === root)
  return index < 0 ? '历史' : `第 ${task.runs.length - index} 次`
}
export function deliveryLabel(task: Task, id: string) {
  return `${attempt(task, id)}执行的交付`
}
export function acceptanceRequested(task: Task, run: RunSummary) {
  return run.workRevision === task.workRevision && !run.rejectedAt && !isStage(run) &&
    (task.separateAcceptance || task.dependencies?.some(p => !p.withdrawn && !p.runId && !p.error &&
      p.inputs.some(i => i.kind === 'acceptance' && i.source === task.id && (!i.runId || i.runId === run.id))))
}
export function pendingSelections(task: Task) {
  return pendingSteps(task).filter(p => !p.error && p.inputs.some(i => i.kind === 'selection' && !i.selection && !i.matched))
}
export function advanceFrom(task: Task) {
  return task.runs.find(r => r.id === task.advanceRunId)
}

export function queueReason(run: RunQueue) {
  if (!queued(run)) return
  if (run.modelQueued) return '等待模型来源'
  return run.exclusive?.length ? '等待工位与独占资源' : '等待空闲工位'
}

export function runLabel(task: Task, run: RunSummary) {
  if (run.rejectedAt) return '已退回'
  if (task.acceptances?.some(a => a.runId === run.id)) return '已验收'
  if (queued(run)) return '排队中'
  if (awaitingChildren(task, run)) return '等待子任务'
  if (run.status === 'running' && run.access === 'develop') return '执行中'
  if (run.status !== 'succeeded') return statuses[run.status]
  if (run.nextStep) return awaitingTeam(task, run) ? '等待反馈' : '已安排协作'
  if (run.parentRunId) return '已回报'
  if (isStage(run)) return '阶段成果'
  if (run.feedback && !run.feedback.response && !questionFor(task, run)) return run.feedback.gap ? '意见受阻' : '尚未交付'
  if (questionFor(task, run)) return '提出问题'
  if (!run.submission) return run.question ? '对话回复' : '执行结束'
  return run.submission.kind === 'historical' ? '历史交付' : '已交付'
}

export const statuses = {
  running: '调查中',
  succeeded: '执行结束',
  failed: '执行失败',
  stopped: '已停止',
  interrupted: '已中断',
}
type MailState = Pick<Mail, 'status' | 'modelQueued'>

export function waitingForModel(mail: MailState) {
  return mail.status === 'running' && mail.modelQueued === true
}

export function investmentNote({ account, reason, urgency, deferUntil }: Investment) {
  const priority = { interactive: '即时咨询', commitment: '承诺', unblock: '解阻', background: '后台' }[urgency]
  const label = account.replace(/^topic:(\d+)$/, '话题 #$1').replace(/^task:(\d+)$/, '工作 #$1').replace(/^project:(\d+)$/, '项目 #$1')
  return [`投入归属：${label}`, priority, reason, deferUntil && `可推迟至 ${time(deferUntil)}`].filter(Boolean).join(' · ')
}

const mailStatus = {
  queued: '待处理',
  running: '正在回复',
  succeeded: '已回信',
  failed: '回复失败',
  stopped: '回复已停止',
  interrupted: '回复中断',
}
export function mailLabel(mail: MailState, replying = mailStatus.running) {
  if (waitingForModel(mail)) return '排队中 · 等待模型来源'
  return mail.status === 'running' ? replying : mailStatus[mail.status]
}

export function summarize(task: Task) {
  const { phase, description } = progressOf(task)
  const stations = task.internal?.filter(isActiveStation)
  if (stations?.length && ['已记录', '待推进', '待委派'].includes(phase)) {
    const waiting = stations.every(r => r.status === 'queued' || queued(r))
    return { title: task.goal, phase: '进行中' as const, rank: phases.indexOf('进行中'),
      description: waiting ? '内部执行排队中' : `${task.owner} 正在协调内部执行` }
  }
  const accepted = task.runs.find(r => r.id === task.acceptedRunId)
  const open = task.board.find(e => e.kind === 'question' && !e.answer && !e.environmentResolvedAt)
  const detail = phase === '已完成' && task.completion ? `已完成 · ${deliveryLabel(task, task.completion.runId)}`
    : phase === '已验收' && accepted ? `${accepted.executor} 的${attempt(task, accepted.id)}成果`
    : phase === '待答复' && open ? `${description}：${open.remainingQuestion ?? open.text}` : description
  return { title: task.goal, phase, description: detail, rank: phases.indexOf(phase) }
}

export function familyProgress(task: Task, parent?: Task) {
  const { phase, description } = summarize(task)
  if (phase === '已交回' && parent) {
    const current = parent.overall?.reviews.filter(r => r.childTaskId === task.id && parent.overall!.reviewIds.includes(r.id)) ?? []
    const adopted = current.filter(isAdopted)
    const status = adopted.some(r => r.runId === task.runs[0].id) ? '父任务已采用' : adopted.length ? '父任务已采用早期交付，新版待核对'
      : current.some(r => r.decision === 'supplement') ? '已要求补充' : current.some(r => r.needsReview) ? '依据待重核'
      : current.length ? '已另作安排' : `已交回，待${parent.owner}核对`
    return status + (task.separateAcceptance ? ' · 等你单独验收' : '')
  }
  if (phase === '需跟进') return `受阻，待${task.owner}跟进 · ${description}`
  return description
}

export function prioritized(tasks: Task[]) {
  const priority = ['高', '普通', '低']
  return tasks
    .map((task) => ({ task, ...summarize(task) }))
    .sort(
      (a, b) =>
        a.rank - b.rank || priority.indexOf(a.task.priority) - priority.indexOf(b.task.priority) || b.task.id - a.task.id,
    )
}

export type Change = {
  key: string
  at: string
  who: string
  action: string
  text?: string
  runId?: string
  mailId?: number
  kind: '讨论' | '决定' | '咨询' | '交付' | '进展'
}

export function changes(task: Task) {
  const items: Change[] = [{ key: 'new', at: task.createdAt, who: task.creator, action: '提出了这件工作', kind: '进展' }]
  let previous = task.creator
  for (const event of task.teamChanges) {
    items.push({
      key: 'team' + event.id, at: event.createdAt, who: event.name, kind: '进展',
      action: event.kind === 'transfer'
        ? event.agentId ? `接手负责 · 原负责人 ${previous}` : `从 ${previous} 接回工作`
        : event.kind === 'join' ? '加入持续协作' : '结束持续参与',
      text: event.note,
    })
    if (event.kind === 'transfer') previous = event.name
  }
  for (const review of task.reviews) {
    const owner = task.runs.find(r => r.id === review.parentRunId) ?? task.reviews.find(r => r.id === review.parentRunId)
    const runId = executionRoot(task, review.id)
    items.push({
      key: 'review' + review.id, kind: '进展', at: review.startedAt, who: owner?.executor ?? task.owner,
      action: review.assignment ? `请 ${review.executor} 调查` : `邀请 ${review.executor} 复核`,
      text: review.assignment ?? undefined, runId,
    })
    if (review.endedAt && review.status !== 'succeeded') items.push({
      key: 'end' + review.id, kind: '进展', at: review.endedAt, who: review.executor,
      action: (review.assignment ? '调查' : '复核') + statuses[review.status], text: supervisionProgress(review) || review.error || undefined, runId,
    })
  }
  const delivered = new Set(deliveries(task))
  for (const run of task.runs.toReversed()) {
    const { executor: who, id: runId } = run
    items.push({
      key: 'start' + runId,
      kind: '进展',
      at: run.startedAt,
      who,
      runId,
      action: queued(run) ? `排队中 · ${queueReason(run)}` : run.resumedFrom ? `收到${attempt(task, run.resumedFrom)}推进的反馈，自动继续` : run.replyTo
        ? '按答复继续调查'
        : run.sourceRunId
          ? `接着${attempt(task, run.sourceRunId)}成果补充`
          : run.transferId ? '以负责人身份开始推进' : run.access === 'develop' ? '在独立副本开始工作' : '开始调查',
      text: run.question ?? undefined,
    })
    if (!run.endedAt || questionFor(task, run)) continue
    if (run.nextStep) {
      items.push({
        key: 'wait' + runId, at: run.endedAt, kind: '进展', who, runId,
        action: run.status === 'succeeded' ? '安排协作，等反馈后继续' : statuses[run.status],
        text: '原定下一步：' + run.nextStep,
      })
      continue
    }
    const done = delivered.has(run)
    items.push({
      key: 'end' + runId,
      kind: done ? '交付' : '进展',
      at: run.endedAt,
      who,
      runId,
      action: done ? `提交了${attempt(task, runId)}成果` : !run.agentId ? '留下旧版样本' : runLabel(task, run),
      text: supervisionProgress(run) || run.error || undefined,
    })
  }
  for (const entry of task.board) {
    const review = task.reviews.find(r => r.id === entry.runId)
    const runId = entry.runId ? executionRoot(task, entry.runId) : undefined
    items.push({
      key: 'post' + entry.id,
      kind: entry.kind === 'decision' ? '决定' : '讨论',
      at: entry.createdAt,
      who: entry.author,
      action: { note: review?.assignment ? '报告调查进展' : review ? '提交复核意见' : '留言', question: '提出问题', decision: '作出决定' }[entry.kind],
      text: entry.text,
      runId,
    })
    if (entry.answeredAt && entry.answer)
      items.push({
        key: 'answer' + entry.id,
        kind: '决定',
        at: entry.answeredAt,
        who: '我',
        action: `答复了 ${entry.author}` + (entry.requirementDecision ? ` · 问题 #${entry.id} · 决定 #${entry.requirementDecision}` : ''),
        text: entry.answer,
        runId,
      })
  }
  for (const m of task.consultations)
    items.push({
      key: 'mail' + m.id,
      kind: '咨询',
      at: m.createdAt,
      who: m.fromName,
      action: `向 ${m.toName} 咨询 · ${mailLabel(m)}`,
      runId: executionRoot(task, m.runId),
      mailId: m.id,
    })
  for (const record of task.acceptances ?? [])
    items.push({
      key: 'accepted' + record.id,
      kind: '决定',
      at: record.acceptedAt,
      who: record.actor ?? '旧记录（验收人未记载）',
      action: `${record.runId ? `验收了${attempt(task, record.runId)}成果` : '验收了工作'} · ${record.conclusion}`,
      runId: record.runId ?? undefined,
    })
  return items.reverse().sort((a, b) => b.at.localeCompare(a.at))
}
