import type { Mail } from '../src/mail.ts'
import type { Agent, Desk, RunSummary, Task } from '../src/model.ts'
import { awaitingTeam, mailLabel, queueReason, runLabel, taskLink, waiting, waitingForModel } from './work.ts'
import { awaitingChildren, pendingSteps, stepProgress, progressOf, queued, recovering, slotProgress, supervisionProgress } from '../src/progress.ts'

export type Station = 'map' | 'design' | 'workshop' | 'inspect'
export type Activity = {
  kind: 'working' | 'waiting' | 'decision' | 'reported' | 'related'
  title: string
  owner?: string
  label: string
  detail?: string
  next?: string
  href: string
  station?: Station
  recipientId?: number | null
  taskId?: number
  execution?: 'run' | 'assignment' | 'review' | 'consultation'
}
export type GuildMember = {
  agent: Agent
  name: string
  responsibilities: Task[]
  activities: Activity[]
  envelopes: Envelope[]
  workCount: number
  state: Exclude<Activity['kind'], 'related'> | 'idle'
  station: Station | 'rest'
}

// A station is a visual cue, not evidence that a member is executing a task.
function vocation(role: string): Station {
  const title = role.split(/[·，。\n]/)[0]
  if (/测试|核验|复核|质检|验收|\bqa\b/i.test(title)) return 'inspect'
  if (/设计|产品|体验|美术|\bux\b/i.test(title)) return 'design'
  if (/开发|工程师|编程|全栈|制作|developer/i.test(title)) return 'workshop'
  return 'map'
}

function post(run: RunSummary): Station | undefined {
  if (!run.parentRunId && (run.autonomous || run.transferId)) return 'map'
  if (run.parentRunId && !run.assignment) return 'inspect'
  if (run.assignment && run.access === 'develop') return 'workshop'
}

function execution(run: RunSummary): Activity['execution'] {
  return run.assignment ? 'assignment' : run.parentRunId ? 'review' : 'run'
}

function job(task: Task, run: RunSummary, names: Map<number, string>): Activity {
  const pending = [
    ...task.reviews.filter(r => r.parentRunId === run.id && r.status === 'running')
      .map(r => (names.get(r.agentId!) ?? r.executor) + (r.assignment ? ' 的回报' : ' 的复核')),
    ...task.consultations.filter(m => m.runId === run.id && (m.status === 'running' || m.status === 'queued'))
      .map(m => (names.get(m.agentId) ?? m.toName) + ' 的回信'),
  ]
  const link = { title: task.goal, href: taskLink(task, run.parentRunId ?? run.id), station: post(run), execution: execution(run) }
  if (queued(run)) return { ...link, kind: 'waiting', label: '排队中', detail: [run.modelQueued ? queueReason(run) : slotProgress(run), supervisionProgress(run)].filter(Boolean).join(' · ') }
  if (awaitingChildren(task, run)) return { ...link, kind: 'waiting', label: '等待子任务', detail: supervisionProgress(run), next: `下一步：${run.nextStep}` }
  if (pending.length || awaitingTeam(task, run)) {
    return { ...link, kind: 'waiting', label: '等待反馈', next: run.nextStep ? `收齐后由${run.executor}接续：${run.nextStep}` : undefined, detail: pending.length ? '在等 ' + pending.join('、') : '等待本轮接续' }
  }
  const label = run.assignment ? '分工执行中' : run.parentRunId ? '复核中' : '执行中'
  const detail = [run.assignment, slotProgress(run), supervisionProgress(run), !run.supervision && run.lastActivity && '最近活动：' + run.lastActivity].filter(Boolean).join('\n')
  return { ...link, kind: 'working', label, detail }
}

const rank = { decision: 0, working: 1, waiting: 2, reported: 3, related: 4 }
export type Envelope = Pick<Mail, 'id' | 'agentId' | 'taskId' | 'status' | 'createdAt' | 'replyTo' | 'modelQueued'>

export function guild(desk: Pick<Desk, 'agents' | 'tasks'>, letters: Envelope[] = []) {
  const counts = new Map<string, number>()
  for (const a of desk.agents) counts.set(a.name, (counts.get(a.name) ?? 0) + 1)
  const names = new Map(desk.agents.map(a => [a.id, counts.get(a.name)! > 1 ? `${a.name} #${a.id}` : a.name]))
  const byId = new Map(desk.agents.map(a => [a.id, {
    activities: [] as Activity[], work: new Set<string>(),
    responsibilities: [] as Task[], envelopes: [] as Envelope[],
  }]))
  const decisions: Activity[] = []
  for (const task of desk.tasks) {
    // Archiving changes the shelf, not the lifecycle of a run or an open question.
    if (task.closedAt || task.canceledAt) continue
    const { goal: title, owner } = task
    const active = [...task.runs, ...task.reviews].filter(r => r.status === 'running' || awaitingTeam(task, r))
    const questions = waiting(task)
    const involved = new Set<number>()
    function add(id: number | null, item: Activity) {
      if (id === null) return
      const member = byId.get(id)
      if (!member) return
      member.activities.push({ ...item, owner, taskId: task.id })
      if (item.kind !== 'related') member.work.add(taskLink(task))
      involved.add(id)
    }
    for (const run of active) add(run.agentId, job(task, run, names))
    for (const plan of pendingSteps(task)) {
      const step: Activity = { title, href: taskLink(task), kind: plan.error ? 'related' : 'waiting',
        label: plan.error ? '需跟进' : '等待前置', detail: stepProgress(plan) }
      add(plan.agentId, step)
      if (task.ownerAgentId !== plan.agentId) add(task.ownerAgentId, { ...step, kind: 'related' })
    }
    for (const entry of questions) {
      const run = task.runs.find(r => r.id === entry.runId)
      const item: Activity = {
        kind: entry.answer ? 'related' : 'decision', title, href: taskLink(task, run?.id),
        label: entry.answer ? '已答复 · 可继续' : '等你决定', detail: entry.remainingQuestion ?? entry.text,
        station: run && post(run),
      }
      const id = entry.agentId ?? run?.agentId ?? null
      if (!entry.answer) {
        const author = id === null ? entry.author : names.get(id) ?? entry.author
        decisions.push({ ...item, owner, taskId: task.id, label: `${author} 提问` })
      }
      add(id, item)
    }
    if (task.workflowStatus === 'approval') {
      decisions.push({ kind: 'decision', title, owner, taskId: task.id, label: '工作流待确认', href: '#capabilities/workflows/' + task.id })
    }
    // A running continuation uses the previous reports. Once it dispatches again,
    // only the new round is pending, even though resumedFrom still points back.
    const rounds = new Set(active.map(r => r.id))
    for (const run of active) {
      if (run.status === 'running' && run.resumedFrom) rounds.add(run.resumedFrom)
    }
    for (const review of task.reviews) {
      if (review.status === 'running' || !review.parentRunId || !rounds.has(review.parentRunId)) continue
      add(review.agentId, {
        kind: review.status === 'succeeded' ? 'reported' : 'related', title, execution: review.status === 'succeeded' ? execution(review) : undefined,
        href: taskLink(task, review.parentRunId), label: (review.assignment ? '分工 · ' : '复核 · ') + runLabel(task, review),
        station: post(review), recipientId: task.runs.find(r => r.id === review.parentRunId)?.agentId,
      })
    }
    for (const m of task.consultations) {
      if (m.status !== 'running' && !(m.status === 'succeeded' && rounds.has(m.runId))) continue
      const parent = task.reviews.find(r => r.id === m.runId)?.parentRunId ?? m.runId
      add(m.agentId, {
        kind: waitingForModel(m) ? 'waiting' : m.status === 'running' ? 'working' : 'reported', title, href: taskLink(task, parent), execution: 'consultation',
        label: mailLabel(m, '正在回信'),
        recipientId: [...task.runs, ...task.reviews].find(r => r.id === m.runId)?.agentId,
      })
    }
    if (task.archivedAt) continue
    const last = task.runs.find(r => r.workRevision === task.workRevision)
    if (last?.agentId && !active.includes(last) && !questions.some(q => q.runId === last.id)) {
      const retry = recovering(last)
      add(last.agentId, { kind: retry ? 'waiting' : 'related', title, href: taskLink(task, last.id), execution: retry ? execution(last) : undefined,
        label: retry ? '等待接续' : runLabel(task, last), detail: supervisionProgress(last) })
    }
    for (const id of new Set([task.ownerAgentId, ...task.participantIds, !last ? task.agentId : null])) {
      if (id === null) continue
      const owns = id === task.ownerAgentId
      const participates = task.participantIds.includes(id)
      if (owns || participates) byId.get(id)?.responsibilities.push(task)
      if (involved.has(id)) continue
      const label = owns ? '负责推进' : participates ? '持续参与' : '计划委派'
      add(id, { kind: 'related', title, href: taskLink(task), label, detail: progressOf(task).description })
    }
  }
  // Like the inbox, group by the original letter, but count every running branch.
  const direct = letters.filter(m => m.taskId === null && (!('fromId' in m) || m.fromId === null))
    .toSorted((a, b) => b.id - a.id)
  const roots = new Map<number, number>()
  for (const { id, replyTo } of direct.toReversed()) {
    roots.set(id, replyTo === null ? id : roots.get(replyTo) ?? replyTo)
  }
  const shown = new Set<number>()
  for (const mail of direct) {
    const { id, agentId, taskId, status, createdAt, replyTo, modelQueued } = mail
    const member = byId.get(agentId)
    if (!member) continue
    const root = roots.get(id)!
    if (!shown.has(root)) {
      shown.add(root)
      member.envelopes.push({ id, agentId, taskId, status, createdAt, replyTo, ...modelQueued && { modelQueued } })
    }
    if (status !== 'running') continue
    const href = '#mail/' + id
    member.work.add(href)
    member.activities.push({ kind: waitingForModel(mail) ? 'waiting' : 'working', title: '独立对话', label: mailLabel(mail, '正在回信'), href })
  }
  const members = desk.agents.map((agent): GuildMember => {
    const { activities, work, responsibilities, envelopes } = byId.get(agent.id)!
    activities.sort((a, b) => rank[a.kind] - rank[b.kind])
    // One pose, but never mask a separate question or wait behind that pose.
    const live = activities.find(a => a.kind === 'working') ?? activities.find(a => a.kind === 'waiting') ?? activities[0]
    const state = !live || live.kind === 'related' ? 'idle' : live.kind
    return { agent, name: names.get(agent.id)!, responsibilities, envelopes,
      activities, workCount: work.size, state,
      station: state === 'idle' ? 'rest' : live.station ?? vocation(agent.role) }
  })
  return { members, decisions }
}
