import { useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, ArrowUpRight, BookOpen, Mail, MessageCircle, X } from 'lucide-react'
import type { Desk, Task } from '../src/model.ts'
import { deliveryFacts, isStage } from '../src/delivery-facts.ts'
import { selected as defaultPreset } from '../src/choices.ts'
import { progressOf } from '../src/progress.ts'
import type { Activity, GuildMember } from './guild.ts'
import { poseLabel } from './guild-hall.tsx'
import type { Chat } from './mail.tsx'
import type { TeamActions, TeamMemory } from './team.tsx'
import { deliveries, mailStatus, runLabel, taskLink, time, waiting } from './work.ts'
import './member-detail.css'

type Props = {
  member: GuildMember
  desk: Desk
  actions: TeamActions
  openChat: (chat: Chat) => void
  close: () => void
  memory: TeamMemory
  chatOpen: boolean
  returnToChat?: () => void
}

function Responsibility({ task, parent, id, items }: { task: Task; parent?: Task; id: number; items: Activity[] }) {
  const roles = [task.ownerAgentId === id && '负责推进', task.participantIds.includes(id) && '持续参与']
  const { phase, description } = progressOf(task)
  const questions = waiting(task)
  const versions = deliveries(task)
  const { latestDeliveryRunId, acceptedRunId, lastAcceptedRunId, adoptions } = deliveryFacts(task, parent?.overall)
  const latest = versions.find(r => r.id === latestDeliveryRunId && r.workRevision === task.workRevision)
  const adopted = new Set(adoptions.filter(a => a.childTaskId === task.id).map(a => a.runId))
  const selected = new Set([latest?.id, acceptedRunId, lastAcceptedRunId, ...adopted])
  const pending = task.separateAcceptance && phase === '待你选择' && latest && !latest.rejectedAt && !isStage(latest)
  const badge = phase === '待答复' ? '等你决定' : pending ? '成果待你验收' : phase
  const targets = new Set([taskLink(task), ...questions.map(q => taskLink(task, q.runId ?? undefined))])
  for (const runId of selected) if (runId) targets.add(taskLink(task, runId))
  const links = items.filter(a => !targets.has(a.href) || a.label.startsWith('分工 · ') || a.label.startsWith('复核 · '))
  const tone = phase === '待答复' ? 'decision' : phase === '待你选择' || phase === '需跟进' ? 'waiting' : phase === '已验收' ? 'working' : 'related'
  return <div className="md-card" data-kind={tone}>
    <a className="md-main" href={taskLink(task)} data-detail-key={`work-${task.id}`}>
      <span className="md-line"><strong>#{task.id} {task.goal}</strong><span className="md-badge">{badge}</span></span>
      <span className="md-roles">{roles.map(role => role && <b key={role}>{role}</b>)}负责人：{task.owner}</span>
      <span>{description}</span>
      <span className="md-go">查看工作<ArrowUpRight /></span>
    </a>
    {questions.map(q => <a className="md-sub" key={q.id} data-detail-key={`question-${q.id}`} href={taskLink(task, q.runId ?? undefined)}>
      {q.answer ? '已答复' : '等待你决定'} · {q.remainingQuestion ?? q.text}<ArrowUpRight />
    </a>)}
    {links.map((a, i) => <a key={a.href + i} className="md-sub" data-detail-key={`recent-${a.href}-${i}`} href={a.href}>
      {[a.label, a.detail, a.next].filter(Boolean).join(' · ')}<ArrowUpRight />
    </a>)}
    {versions.map((run, index) => {
      if (!selected.has(run.id)) return null
      const accepted = acceptedRunId === run.id || lastAcceptedRunId === run.id
      const notes = []
      if (accepted) notes.push(run.id === task.acceptedRunId ? '已验收' : '上次已验收')
      else if (run.rejectedAt) notes.push('已退回')
      else if (isStage(run)) notes.push('阶段成果')
      else if (latest === run && parent && !task.separateAcceptance && !adopted.has(run.id)) notes.push(`待${parent.owner}核对`)
      if (adopted.has(run.id)) notes.push('父任务已采用')
      return <a key={run.id} className="md-version" href={taskLink(task, run.id)} data-detail-key={`version-${run.id}`}
        data-kind={accepted ? 'working' : run.rejectedAt ? 'decision' : 'waiting'}>
        <span><BookOpen /> 读第 {versions.length - index} 版成果</span><span>{notes.join(' · ')}</span>
      </a>
    })}
  </div>
}

function Activities({ items, tasks, id }: { items: Activity[]; tasks: Map<number, Task>; id: number }) {
  const counts = new Map<string, number>()
  return items.map(a => {
    const task = tasks.get(a.taskId!)!
    const oneOff = a.execution && task.ownerAgentId !== id && !task.participantIds.includes(id)
    const consultation = a.execution === 'consultation'
    const kind = a.execution === 'review' ? '公开复核' : consultation ? '工作咨询' : a.execution === 'assignment' ? '分工调查' : ''
    const role = [oneOff && !consultation && '临时协助', kind].filter(Boolean).join(' · ')
    const badge = a.kind === 'reported' && a.execution === 'assignment' ? '分工已回报（待负责人核对）' : a.label
    const occurrence = counts.get(a.href) ?? 0
    counts.set(a.href, occurrence + 1)
    const key = `${a.execution ? 'round' : 'activity'}-${a.href}-${occurrence}`
    return <a className="md-card md-main" key={key} data-detail-key={key} href={a.href} data-kind={a.kind}>
      <span className="md-line"><strong>#{task.id} {a.title}</strong><span className="md-badge">{badge}</span></span>
      <span className="md-roles">{role && <b>{role}</b>}负责人：{task.owner}</span>
      {a.detail && <span>{a.detail}</span>}
      {a.next && <span>{a.next}</span>}
      <span className="md-go">查看工作<ArrowUpRight /></span>
    </a>
  })
}

function History({ tasks, id }: { tasks: Task[]; id: number }) {
  const rows: { key: string; at: string; task: Task; href: string; label: string; note?: string | null }[] = []
  for (const task of tasks) {
    let previous: Pick<Task['teamChanges'][number], 'agentId' | 'name'> = { agentId: null, name: task.creator }
    for (const change of task.teamChanges) {
      const transfer = change.kind === 'transfer'
      if (change.agentId === id || (transfer && previous.agentId === id)) {
        const label = transfer ? `${previous.name} 将工作转交给 ${change.name}`
          : `${change.name} ${change.kind === 'join' ? '加入持续协作' : '结束持续参与'}`
        rows.push({ key: `change-${change.id}`, at: change.createdAt, task, href: taskLink(task), label, note: change.note })
      }
      if (transfer) previous = change
    }
    const versions = new Map(deliveries(task).map((run, i, all) => [run.id, all.length - i]))
    for (const run of [...task.runs, ...task.reviews]) {
      if (run.agentId !== id || run.status === 'running') continue
      const edition = versions.get(run.id)
      const kind = run.assignment ? '分工调查' : run.parentRunId ? '公开复核' : run.transferId ? '负责推进' : '调查'
      const version = edition ? `第 ${edition} 版成果 · ` : ''
      rows.push({ key: `past-${run.id}`, at: run.endedAt ?? run.startedAt, task, href: taskLink(task, run.parentRunId ?? run.id),
        label: `${run.executor} · ${kind} · ${version}${runLabel(task, run)}`, note: run.assignment })
    }
  }
  rows.sort((a, b) => b.at.localeCompare(a.at))
  return rows.length ? <ul>{rows.map(row => <li key={row.key}>
    <a href={row.href} data-detail-key={row.key}>
      <time dateTime={row.at}>{time(row.at)}</time>
      <b>#{row.task.id} {row.task.goal}</b><span>{row.label}</span>
      {row.note && <span>{row.note}</span>}
    </a>
  </li>)}</ul> : <p>暂无过往调查或交接记录</p>
}

export function MemberDetail(props: Props) {
  return <Detail key={props.member.agent.id} {...props} />
}

function Detail({ member, desk, actions, openChat, close, memory, chatOpen, returnToChat }: Props) {
  const { agent, responsibilities, activities, envelopes } = member
  const { id, presets = [] } = agent
  const preset = defaultPreset(agent)
  const model = preset?.model ?? agent
  const editable = desk.practice !== 'active'
  const panel = useRef<HTMLElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const [view] = useState<NonNullable<TeamMemory['detail']>>(() => memory.detail?.id === id ? memory.detail : { id, y: 0 })
  const [history, expand] = useState(!!view.history)
  useLayoutEffect(() => {
    memory.detail = view
    const region = panel.current!
    const scroll = body.current!
    scroll.scrollTop = view.y
    if (!region.closest('[inert]')) {
      const target = view.focus && region.querySelector<HTMLElement>(`[data-detail-key="${CSS.escape(view.focus)}"]`)
      if (target) target.focus({ preventScroll: true })
      else if (getComputedStyle(region).position === 'fixed') region.focus({ preventScroll: true })
    }
    return () => { view.y = scroll.scrollTop }
  }, [memory, view])

  const tasks = new Map(desk.tasks.map(t => [t.id, t]))
  const ongoing = new Set(responsibilities.map(t => t.id))
  const work = activities.filter(a => a.taskId !== undefined && tasks.has(a.taskId))
  const executions = work.filter(a => a.execution)
  const related = work.filter(a => !a.execution && !ongoing.has(a.taskId!))
  const status = poseLabel(member)
  return <section ref={panel} className="member-detail" role="region" aria-label={member.name} tabIndex={-1} data-chat-open={chatOpen}
    onFocusCapture={e => { view.focus = e.target.dataset.detailKey }}
    onClickCapture={e => {
      const target = (e.target as Element).closest<HTMLElement>('[data-detail-key]')
      if (target) view.focus = target.dataset.detailKey
      view.y = body.current!.scrollTop
    }}>
    <div className="md-back" data-origin={!!returnToChat}>
      <button className={returnToChat ? 'quiet chat-return' : 'quiet md-team'} onClick={returnToChat ?? close}>
        <ArrowLeft />{returnToChat ? '回到原话题' : '团队'}
      </button>
      <button className="quiet md-close" aria-label="关闭" onClick={close}><X /><span>关闭</span></button>
    </div>
    <div className="md-identity" data-kind={member.state}>
      <span className="md-portrait" data-costume={(id - 1) % 4} aria-hidden="true" />
      <div>
        <h2>{member.name} <span className="md-badge">{status}</span></h2>
        <p>{agent.role} · {model.model} · {model.provider}</p>
        <p>默认预设：{preset?.name ?? '成员基础'}</p>
      </div>
    </div>
    <div className="md-actions">
      <button className="primary" data-detail-key="consult" onClick={() => openChat({ kind: 'person', id })}>
        <MessageCircle />单独聊聊
      </button>
      {editable && <>
        <button data-detail-key="edit" onClick={() => actions.edit(agent)}>编辑</button>
        <button data-detail-key="preset" aria-label={`能力与预设 (${presets.length})`} onClick={() => actions.profile(agent)}>预设 ({presets.length})</button>
      </>}
    </div>
    <div className="detail-body" ref={body} onScroll={e => { view.y = e.currentTarget.scrollTop }}>
      <div className="guild-activities">
        <section>
          <h3>负责与参与的工作<span>{responsibilities.length} 项</span></h3>
          {responsibilities.map(task => <Responsibility key={task.id} task={task} id={id}
            parent={task.parentTaskId ? tasks.get(task.parentTaskId) : undefined}
            items={work.filter(a => !a.execution && a.taskId === task.id)} />)}
          {!responsibilities.length && <p>{!work.length ? '暂无进行中的工作' : '暂无负责或持续参与的工作'}</p>}
        </section>
        <section>
          <h3>当前分工与回报<span>{executions.length} 项</span></h3>
          <Activities items={executions} tasks={tasks} id={id} />
          {!executions.length && <p>暂无本轮分工</p>}
          {!!related.length && <>
            <b className="md-other">相关工作与最近活动</b>
            <Activities items={related} tasks={tasks} id={id} />
          </>}
        </section>
      </div>
      <section>
        <h3>单独聊聊<span>{envelopes.length} 个话题</span></h3>
        {envelopes.map(mail => <button className="md-letter" key={mail.id} data-detail-key={`letter-${mail.id}`}
          onClick={() => openChat({ kind: 'thread', id: mail.id })}>
          <span><b><Mail /> 信封 #{mail.id} · {mail.status === 'running' ? '回信中' : mailStatus[mail.status]}</b>
            <time dateTime={mail.createdAt}>{time(mail.createdAt)}</time></span>
          <span>打开话题<ArrowUpRight /></span>
        </button>)}
        {!envelopes.length && <p>暂无独立咨询</p>}
      </section>
      <details className="md-history" open={history} onToggle={e => {
        view.history = e.currentTarget.open
        expand(view.history)
      }}>
        <summary data-detail-key="history">过往记录</summary>
        {history && <History tasks={desk.tasks} id={id} />}
      </details>
      <div className="md-footer">
        <a href="#agents/manage" data-detail-key="manage">前往成员管理台账 <ArrowRight /></a>
        {editable && <button className="danger quiet" data-detail-key="delete" onClick={() => actions.remove(agent)}>删除成员</button>}
      </div>
    </div>
  </section>
}
