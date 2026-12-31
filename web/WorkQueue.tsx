import { useId, useMemo, useState } from 'react'
import { ChevronRight, ListTodo, MessageCircle, Search } from 'lucide-react'
import type { Desk, Task } from '../src/model.ts'
import { Avatar } from './avatar.tsx'
import { guild } from './guild.ts'
import type { Chat } from './mail.tsx'
import { brief } from './today.tsx'
import { prioritized, taskLink } from './work.ts'
import './work-queue.css'

type Props = {
  desk: Desk
  current: Task
  scoped: boolean
  openChat: (chat: Chat) => void
  onNavigate: () => void
}

const states = { working: '执行中', waiting: '等待中', decision: '等你决定', reported: '已回报', idle: '空闲' }

function queue(desk: Desk, currentId: number) {
  const { requests, parents, review } = brief(desk.tasks)
  const reviews = new Set(review.map(item => item.task.id))
  const pending = new Map<number, number>()
  for (const task of requests) pending.set(task.id, (pending.get(task.id) ?? 0) + 1)
  const projects = new Map(desk.projects.map(p => [p.id, p.name]))
  const rows = prioritized(desk.tasks).map(({ task, phase }) => ({
    task, phase, count: pending.get(task.id) ?? 0, review: reviews.has(task.id),
    project: task.projectId === null ? '独立工作' : projects.get(task.projectId) ?? '项目工作',
  }))
  const byId = new Map(rows.map(row => [row.task.id, row]))
  const children = new Map<number, typeof rows>()
  const roots: typeof rows = []
  let total = 0
  for (const row of rows) {
    const { task } = row
    if (task.archivedAt && task.id !== currentId) continue
    total++
    // Today 不收录已归档子任务；从归档直接进入时仍保留当前项的父级。
    const parent = task.archivedAt && task.parentTaskId ? byId.get(task.parentTaskId)?.task : parents.get(task)
    if (!parent || parent.projectId !== task.projectId) {
      roots.push(row)
      continue
    }
    if (!children.has(parent.id)) {
      children.set(parent.id, [])
      if (parent.archivedAt && parent.id !== currentId) roots.push(byId.get(parent.id)!)
    }
    children.get(parent.id)!.push(row)
  }
  const groups = roots.map(root => {
    const items = children.get(root.task.id) ?? []
    items.sort((a, b) => Number(!!b.count) - Number(!!a.count))
    return { root, items, pending: !!root.count || items.some(item => item.count) }
  })
  groups.sort((a, b) => Number(b.pending) - Number(a.pending))
  return { groups, total, count: requests.length }
}

type Row = ReturnType<typeof queue>['groups'][number]['root']

export function WorkQueue({ desk, current, scoped, openChat, onNavigate }: Props) {
  const prefix = useId()
  const [scope, filter] = useState<'pending' | 'project' | 'all'>(scoped ? 'project' : 'all')
  const [query, search] = useState('')
  const [expanded, expand] = useState<number[]>([])
  const { groups, count, total } = useMemo(() => queue(desk, current.id), [desk, current.id])
  const { members } = useMemo(() => guild(desk), [desk])
  const term = query.trim().toLowerCase()

  function matches({ task, project, count }: Row) {
    if (scope === 'project' && task.projectId !== current.projectId) return false
    return (scope !== 'pending' || count > 0) && (!term ||
      `#${task.id} ${task.goal} ${task.owner} ${project}`.toLowerCase().includes(term))
  }

  function link({ task, phase, count, project, review }: Row, child = false) {
    const status = task.archivedAt ? '已归档' : count > 1 ? `${count} 项待办`
      : review ? '待复核' : count && task.workflowStatus === 'approval' ? '待确认'
      : child && phase === '待复核' ? '已交回' : phase
    const description = `${prefix}-${task.id}`
    return <a key={task.id} className="wq-link" href={taskLink(task)} onClick={() => onNavigate()}
      aria-current={current.id === task.id ? 'page' : undefined}
      aria-label={`工作队列 · 切换到 #${task.id}`} aria-describedby={description}
      title={`${task.goal}\n${project} · ${task.owner} 负责 · ${status}`}>
      <span id={description}>
        <span className="wq-goal">{task.goal}</span>
        <span className="wq-meta">
          <span>#{task.id}</span>
          <span className="wq-context">{task.owner} · {project}</span>
          <span className={count ? 'wq-pending' : undefined}>{status}</span>
        </span>
      </span>
    </a>
  }

  const visible = groups.map(({ root, items }) => {
    const id = root.task.id
    const children = items.filter(matches)
    if (!matches(root) && !children.length) return null
    const focused = children.filter(item => item.count || item.task.id === current.id)
    const open = expanded.includes(id)
    const shown = term || open ? children : focused
    return <div className="wq-group" key={id}>
      <div className="wq-row">
        {link(root)}
        {!term && children.length > focused.length && <button type="button" className="wq-toggle"
          aria-expanded={open} aria-label={`${open ? '收起' : '展开'} #${id} 的其他子任务`}
          onClick={() => expand(open ? expanded.filter(n => n !== id) : [...expanded, id])}>
          <ChevronRight aria-hidden="true" />{children.length - focused.length}
        </button>}
      </div>
      {!!shown.length && <div className="wq-children">{shown.map(item => link(item, true))}</div>}
    </div>
  })

  return <section className="work-queue" aria-label="工作队列">
    <div className="wq-head">
      <h2><ListTodo aria-hidden="true" />工作队列</h2>
      <div className="wq-filters" role="group" aria-label="筛选队列">
        <button type="button" aria-pressed={scope === 'pending'} onClick={() => filter('pending')}>待办 <b>{count}</b></button>
        <button type="button" aria-pressed={scope === 'project'} onClick={() => filter('project')}>{current.projectId === null ? '独立工作' : '本项目'}</button>
        <button type="button" aria-pressed={scope === 'all'} onClick={() => filter('all')}>全部 <b>{total}</b></button>
      </div>
      <label className="wq-search">
        <Search aria-hidden="true" />
        <input type="search" aria-label="搜索队列" placeholder="搜索工作、项目或负责人"
          value={query} onChange={e => search(e.target.value)} />
      </label>
    </div>
    <div className="wq-list">
      {visible.some(Boolean) ? visible : <p>{term ? '没有匹配的工作' : '暂无匹配的工作'}</p>}
    </div>
    {!!members.length && <section className="wq-team" aria-label="同事">
      <h3>同事 <b>{members.length}</b></h3>
      <div className="wq-people">
        {members.map(({ agent: a, name, state, activities }) => {
          const status = activities.find(item => item.kind === state)?.label ?? states[state]
          return <button key={a.id} type="button" aria-label={`找${a.name}聊聊`}
            aria-describedby={`${prefix}-person-${a.id}`} title={`${name} · ${status}`}
            onClick={() => openChat({ kind: 'person', id: a.id })}>
            <Avatar id={a.id} size={24} />
            <span className="wq-name">{name}</span>
            <span id={`${prefix}-person-${a.id}`} data-state={state}>{status}</span>
            <MessageCircle aria-hidden="true" />
          </button>
        })}
      </div>
    </section>}
  </section>
}
