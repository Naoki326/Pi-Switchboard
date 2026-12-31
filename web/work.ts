import type { RunSummary, Task } from '../src/model.ts'
import { isAdopted } from '../src/adoption-state.ts'
import { remainingItems } from '../src/feedback-items.ts'
import { awaitingTeam } from '../src/task-state.ts'
export { awaitingTeam }

export const historyPreviewSize = 5
export const time = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false })
export const taskLink = (task: Task, runId?: string) => `#desk/${task.id}` + (runId ? '/' + runId : '')
export const attempt = (task: Task, id: string) => `第 ${task.runs.length - task.runs.findIndex((r) => r.id === id)} 次`
export const questionFor = (task: Task, run: RunSummary) =>
  task.board.find((e) => e.kind === 'question' && e.runId === run.id)
export const deliveries = (task: Task) =>
  task.runs.filter((r) => r.status === 'succeeded' && r.agentId && !r.nextStep && !questionFor(task, r) && (!r.feedback || r.feedback.response))
export const reopened = (task: Task) => !task.canceledAt && !task.acceptedAt && task.cycle > 0 && task.runs[0]?.cycle !== task.cycle
export function advanceFrom(task: Task) {
  const previous = task.acceptances?.at(-1)?.runId
  return deliveries(task).find(r => r.cycle === task.cycle || r.id === previous)
}
export const activeRuns = (task: Task) =>
  task.runs.filter(r => r.status === 'running' || awaitingTeam(task, r))

export function runLabel(task: Task, run: RunSummary) {
  if (run.rejectedAt) return '已退回'
  if (task.acceptances?.some(a => a.runId === run.id)) return '已验收'
  if (run.status === 'running' && run.access === 'develop') return '执行中'
  if (run.status !== 'succeeded') return statuses[run.status]
  if (run.nextStep) return awaitingTeam(task, run) ? '等待反馈' : '已安排协作'
  if (run.parentRunId) return '已回报'
  if (run.overall?.gaps.length || remainingItems(run).length) return '阶段成果'
  if (run.feedback && !run.feedback.response && !questionFor(task, run)) return run.feedback.gap ? '意见受阻' : '尚未交付'
  return questionFor(task, run) ? '提出问题' : '已交付'
}

export function waitingForTeam(task: Task, run: RunSummary) {
  const names = [
    ...task.reviews.filter(r => r.parentRunId === run.id && r.status === 'running').map(r => r.executor + ' 的调查'),
    ...task.consultations.filter(m => m.runId === run.id && ['running','queued'].includes(m.status)).map(m => m.toName + ' 的回信'),
  ]
  return `${run.executor} 正在等 ${names.join('、')}`
}

export const transferFor = (task: Task) => task.teamChanges.findLast(c => c.kind === 'transfer')
export function mayResume(task: Task, run: RunSummary) {
  return run.cycle === task.cycle && !run.agentDeleted && (!run.transferId || run.transferId === transferFor(task)?.id) &&
    !task.dependencies?.some(p => p.withdrawn && p.attempts?.includes(run.id))
}
export const waiting = (task: Task) =>
  task.acceptedAt || task.canceledAt ? [] : task.board.filter(e => e.kind === 'question' && !e.environmentResolvedAt && !e.continuationId &&
    (!e.answer || mayResume(task, task.runs.find(r => r.id === e.runId)!)))
export const statuses = {
  running: '调查中',
  succeeded: '已交付',
  failed: '执行失败',
  stopped: '已停止',
  interrupted: '已中断',
}
export const mailStatus = {
  queued: '待处理',
  running: '正在回复',
  succeeded: '已回信',
  failed: '回复失败',
  stopped: '回复已停止',
  interrupted: '回复中断',
}
export const phases = ['待答复', '待复核', '可继续', '需跟进', '进行中', '待推进', '待委派', '已记录', '已验收', '已取消'] as const
export function summarize(task: Task) {
  const [last] = task.runs
  const questions = waiting(task)
  const open = questions.find((e) => !e.answer)
  const accepted = task.runs.find((r) => r.id === task.acceptedRunId)
  function state(phase: (typeof phases)[number], description: string) {
    return { title: task.goal, phase, description, rank: phases.indexOf(phase) }
  }
  if (task.canceledAt) return state('已取消', '不再推进，可查看历史或重新开启')
  if (task.acceptedAt)
    return state('已验收', accepted ? `${accepted.executor} 的${attempt(task, accepted.id)}成果` : '工作已验收')
  if (reopened(task)) return state('进行中', `已重新打开，仍由${task.owner}负责，尚未启动执行`)
  if (open) return state('待答复', `${open.author} 问：${open.remainingQuestion ?? open.text}`)
  const round = task.runs.find(r => awaitingTeam(task, r))
  if (round) return state('进行中', `${waitingForTeam(task, round)}，随后${round.nextStep}`)
  const running = task.runs.find(r => r.status === 'running')
  if (running) {
    const reviewer = task.reviews.find(r => r.parentRunId === running.id && r.status === 'running')
    if (reviewer) return state('进行中', `${running.executor} 请 ${reviewer.executor} 独立复核中`)
    const letter = task.consultations.find((m) => m.runId === running.id && m.status === 'running')
    return state(
      '进行中',
      letter ? `${letter.fromName} 正在等 ${letter.toName} 回信` : `${running.executor} · ${running.lastActivity || '正在调查'}`,
    )
  }
  const review = task.reviews.find(r => r.status === 'running')
  if (review) return state('进行中', `${review.executor} 正在复核`)
  if (task.workflowStatus === 'approval') return state('待答复', '工作流等待人工确认')
  if (task.workflowStatus === 'failed') return state('需跟进', '工作流执行失败，可查看原因并重试')
  if (task.workflowStatus === 'ready' || task.workflowStatus === 'running') return state('进行中', '工作流正在推进')
  const wait = task.dependencies?.find(p => p.target === task.id && !p.withdrawn && !p.runId)
  if (wait) {
    const missing = wait.inputs.filter(i => !i.matched).map(i => `#${i.source} ${i.sourceStep ?? ''}${i.kind === 'version' ? '代码版本' : i.kind === 'acceptance' ? '用户验收' : '交付'}`)
    if (wait.error) return state('需跟进', `${wait.step} · ${wait.error}`)
    return state(wait.cycle ? '需跟进' : '进行中', `${wait.step} · ${wait.cycle ? '相互等待' : '等'} ${missing.join('、')}，随后${wait.executor}接续`)
  }
  if (last?.rejectedAt) return state('需跟进', '交付已退回，可以要求补充')
  if (last && deliveries(task).includes(last)) {
    const remaining = remainingItems(last).length
    return state('待复核', `${last.executor} 提交了${attempt(task, last.id)}成果` + (remaining ? `，仍有 ${remaining} 项待补` : ''))
  }
  if (questions.length) return state('可继续', `你已答复 ${questions[0].author}，尚未继续`)
  if (last && last.status !== 'succeeded')
    return state('需跟进', `${last.executor} · ${last.error || statuses[last.status]}`)
  if (last?.feedback && !last.feedback.response) return state('待推进', `${task.owner} 跟进意见 · ${last.feedback.gap ?? '尚未交回回应成果'}`)
  if (task.ownerAgentId) return state('待推进', `${task.owner} 负责，尚未启动本轮推进`)
  if (task.projectId === null) return state('已记录', task.board.at(-1)?.text || task.context || '在黑板上记录进展和决定')
  return state('待委派', task.board.at(-1)?.text || task.context || '尚未开始调查')
}

export function familyProgress(task: Task, parent?: Task) {
  const { phase, description } = summarize(task)
  if (phase === '待复核' && parent) {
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
    const owner = task.runs.find(r => r.id === review.parentRunId)!
    items.push({
      key: 'review' + review.id, kind: '进展', at: review.startedAt, who: owner.executor,
      action: review.assignment ? `请 ${review.executor} 调查` : `邀请 ${review.executor} 复核`,
      text: review.assignment ?? undefined, runId: owner.id,
    })
    if (review.endedAt && review.status !== 'succeeded') items.push({
      key: 'end' + review.id, kind: '进展', at: review.endedAt, who: review.executor,
      action: (review.assignment ? '调查' : '复核') + statuses[review.status], text: review.error ?? undefined, runId: owner.id,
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
      action: run.resumedFrom ? `收到${attempt(task, run.resumedFrom)}推进的反馈，自动继续` : run.replyTo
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
      text: run.error ?? undefined,
    })
  }
  for (const entry of task.board) {
    const review = task.reviews.find(r => r.id === entry.runId)
    const runId = review?.parentRunId ?? entry.runId ?? undefined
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
      action: `向 ${m.toName} 咨询 · ${mailStatus[m.status]}`,
      runId: task.reviews.find(r => r.id === m.runId)?.parentRunId ?? m.runId,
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
