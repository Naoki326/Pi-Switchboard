import type { RunSummary, Task } from '../src/model.ts'

export const time = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false })
export const taskLink = (task: Task, runId?: string) => `#desk/${task.id}` + (runId ? '/' + runId : '')
export const attempt = (task: Task, id: string) => `第 ${task.runs.length - task.runs.findIndex((r) => r.id === id)} 次`
export const questionFor = (task: Task, run: RunSummary) =>
  task.board.find((e) => e.kind === 'question' && e.runId === run.id)
export const deliveries = (task: Task) =>
  task.runs.filter((r) => r.status === 'succeeded' && r.agentId && !questionFor(task, r))
export const waiting = (task: Task) =>
  task.acceptedAt ? [] : task.board.filter((e) => e.kind === 'question' && !e.continuationId)
export const statuses = {
  running: '调查中',
  succeeded: '已交付',
  failed: '执行失败',
  stopped: '已停止',
  interrupted: '已中断',
}
export const mailStatus = {
  queued: '已投递',
  running: '正在回复',
  succeeded: '已回信',
  failed: '回复失败',
  stopped: '回复已停止',
  interrupted: '回复中断',
}
export const phases = ['待答复', '待复核', '可继续', '需跟进', '进行中', '待委派', '已记录', '已验收'] as const
export function summarize(task: Task) {
  const [last] = task.runs
  const questions = waiting(task)
  const open = questions.find((e) => !e.answer)
  const accepted = task.runs.find((r) => r.id === task.acceptedRunId)
  function state(phase: (typeof phases)[number], description: string) {
    return { title: task.goal, phase, description, rank: phases.indexOf(phase) }
  }
  if (task.acceptedAt)
    return state('已验收', accepted ? `${accepted.executor} 的${attempt(task, accepted.id)}成果` : '工作已验收')
  if (open) return state('待答复', `${open.author} 问：${open.text}`)
  if (last?.status === 'running') {
    const letter = task.consultations.find((m) => m.runId === last.id && m.status === 'running')
    return state(
      '进行中',
      letter ? `${letter.fromName} 正在等 ${letter.toName} 回信` : `${last.executor} · ${last.lastActivity || '正在调查'}`,
    )
  }
  if (last?.status === 'succeeded' && last.agentId && !questionFor(task, last))
    return state('待复核', `${last.executor} 提交了${attempt(task, last.id)}成果`)
  if (questions.length) return state('可继续', `你已答复 ${questions[0].author}，尚未继续`)
  if (last && last.status !== 'succeeded')
    return state('需跟进', `${last.executor} · ${last.error || statuses[last.status]}`)
  if (task.projectId === null) return state('已记录', task.board.at(-1)?.text || task.context || '在黑板上记录进展和决定')
  return state('待委派', task.board.at(-1)?.text || task.context || '尚未开始调查')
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
  for (const run of task.runs.toReversed()) {
    const { executor: who, id: runId } = run
    items.push({
      key: 'start' + runId,
      kind: '进展',
      at: run.startedAt,
      who,
      runId,
      action: run.replyTo
        ? '按答复继续调查'
        : run.sourceRunId
          ? `接着${attempt(task, run.sourceRunId)}成果补充`
          : '开始调查',
      text: run.question ?? undefined,
    })
    if (!run.endedAt || questionFor(task, run)) continue
    const done = run.status === 'succeeded' && run.agentId !== null
    items.push({
      key: 'end' + runId,
      kind: done ? '交付' : '进展',
      at: run.endedAt,
      who,
      runId,
      action: done ? `提交了${attempt(task, runId)}成果` : !run.agentId ? '留下旧版样本' : statuses[run.status],
      text: run.error ?? undefined,
    })
  }
  for (const entry of task.board) {
    const runId = entry.runId ?? undefined
    items.push({
      key: 'post' + entry.id,
      kind: entry.kind === 'decision' ? '决定' : '讨论',
      at: entry.createdAt,
      who: entry.author,
      action: { note: '留言', question: '提出问题', decision: '作出决定' }[entry.kind],
      text: entry.text,
      runId,
    })
    if (entry.answeredAt && entry.answer)
      items.push({
        key: 'answer' + entry.id,
        kind: '决定',
        at: entry.answeredAt,
        who: '我',
        action: `答复了 ${entry.author}`,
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
      runId: m.runId,
      mailId: m.id,
    })
  if (task.acceptedAt)
    items.push({
      key: 'accepted',
      kind: '决定',
      at: task.acceptedAt,
      who: '我',
      action: task.acceptedRunId ? `验收了${attempt(task, task.acceptedRunId)}成果` : '验收了工作',
      runId: task.acceptedRunId ?? undefined,
    })
  return items.reverse().sort((a, b) => b.at.localeCompare(a.at))
}
