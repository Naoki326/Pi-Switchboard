import { useLayoutEffect, useRef, useState } from 'react'
import type { Desk, Task } from '../src/model.ts'
import { CancelTask } from './CancelTask.tsx'
import { historyProjects, internalProgress } from './internal.ts'
import { ProjectResources } from './ProjectResources.tsx'
import type { Chat } from './mail.tsx'
import { activeRuns, changes, familyProgress, historyPreviewSize, phases, prioritized, taskLink, time, waiting, type Change } from './work.ts'
import './projects.css'

export type Shelf = 'work' | 'events' | 'archive'
type Scope = number | null | undefined
type Props = {
  desk: Desk
  mode: Shelf
  scope: Scope
  register: () => void
  refresh: () => Promise<void>
  openChat: (chat: Chat) => void
  initialQuery?: string
}
type Reading = {
  search: { phase: string; query: string }
  directory?: string
  expanded: number[]
  category?: Change['kind'] | ''
  showAll?: boolean
  focus?: string
  y?: number
  directoryY?: number
}
const modes = [['work', '工作列表'], ['events', '动态'], ['archive', '归档']] as const
export function shelfLink(mode: Shelf, scope: Scope = undefined) {
  if (scope === undefined) return mode === 'work' ? '#desk' : '#' + mode
  const key = scope ?? 'none'
  return mode === 'events' ? '#events/' + key : '#project/' + key + (mode === 'archive' ? '/archive' : '')
}

function useReading(route: string, initialQuery?: string) {
  const list = useRef<HTMLElement>(null)
  const key = 'library:' + location.pathname + route
  const [view, update] = useState<Reading>(() => {
    const saved = initialQuery === undefined && sessionStorage.getItem(key)
    return saved ? JSON.parse(saved) : { search: { query: initialQuery ?? '', phase: '' }, expanded: [], y: 0 }
  })
  const snapshot = useRef({ ...view })
  useLayoutEffect(() => {
    const reading = snapshot.current
    const container = list.current!
    const directory = container.querySelector<HTMLElement>('.project-grid')!
    const current = directory.querySelector<HTMLElement>('[aria-current]')
    directory.scrollTop = reading.directoryY ?? (current ? Math.max(0, current.offsetTop + current.offsetHeight - directory.clientHeight) : 0)
    const target = [...container.querySelectorAll<HTMLElement>('[data-reading]')]
      .find(el => el.dataset.reading === reading.focus)
    const input = container.querySelector<HTMLInputElement>('.filters input')
    const focus = target ?? (window.matchMedia('(pointer: fine)').matches ? input : null)
    focus?.focus({ preventScroll: true })
    window.scrollTo(0, reading.y ?? 0)
    function remember(event: Event) {
      if (location.hash !== route) return
      const trigger = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-reading]') : null
      if (trigger) reading.focus = trigger.dataset.reading
      reading.y = window.scrollY
      reading.directoryY = directory.scrollTop
      sessionStorage.setItem(key, JSON.stringify(reading))
    }
    container.addEventListener('click', remember, true)
    container.addEventListener('focusin', remember)
    directory.addEventListener('scroll', remember)
    window.addEventListener('scroll', remember)
    window.addEventListener('pagehide', remember)
    return () => {
      container.removeEventListener('click', remember, true)
      container.removeEventListener('focusin', remember)
      directory.removeEventListener('scroll', remember)
      window.removeEventListener('scroll', remember)
      window.removeEventListener('pagehide', remember)
    }
  }, [key, route])
  useLayoutEffect(() => {
    const { search, expanded, category, showAll, directory } = view
    Object.assign(snapshot.current, { search, expanded, category, showAll, directory })
    sessionStorage.setItem(key, JSON.stringify(snapshot.current))
  }, [key, view])
  return { list, view, change: (patch: Partial<Reading>) => update(previous => ({ ...previous, ...patch })) }
}

const directoryKey = (text: string) => text.toLowerCase().replaceAll('\\', '/')
function Directory({ desk, mode, scope, register, query, search }: Pick<Props, 'desk' | 'mode' | 'scope' | 'register'> & {
  query: string; search: (text: string) => void
}) {
  const counts = new Map<Scope, { work: number; children: number; archive: number }>()
  for (const task of desk.tasks) {
    for (const id of [undefined, task.projectId]) {
      const count = counts.get(id) ?? { work: 0, children: 0, archive: 0 }
      count[task.archivedAt ? 'archive' : task.parentTaskId ? 'children' : 'work']++
      counts.set(id, count)
    }
  }
  const history = historyProjects(desk.tasks)
  const term = directoryKey(query.trim())
  const projects = desk.projects.filter(p => directoryKey(p.name).includes(term) || p.resources.some(r => directoryKey(r.path).includes(term)))
  function range(id: Scope, name: string, path?: string) {
    const { work, children, archive } = counts.get(id) ?? { work: 0, children: 0, archive: 0 }
    const kind = id === undefined ? 'project-switch' : id === null ? 'independent-card' : 'project-card'
    const target = id != null && history.has(id) && mode === 'work' ? 'archive' : mode
    return <a key={kind + id} className={kind} href={shelfLink(target, id)} title={path}
      data-reading={`scope-${id}`} aria-current={scope === id ? 'page' : undefined}>
      <span><span>{name}</span>
        {path && <small className="project-path"><bdi dir="ltr">{path}</bdi></small>}
        {id === undefined && scope !== undefined && <small>{scope === null ? '返回工作' : '切换项目'}</small>}
        {(id === null || !!children || !!archive) && <small>{work} 件工作{!!children && ` · ${children} 个子任务`}{(id === null || !!archive) && ` · ${archive} 件归档`}</small>}
      </span>
      <b>{work + children}</b>
    </a>
  }
  return <aside className="work-directory" aria-label="工作范围">
    <header className="work-head">
      <h2>工作范围</h2>
      {desk.practice !== 'active' && <button data-reading="register" onClick={register}>登记项目</button>}
    </header>
    <div className="project-search">
      <input type="search" data-reading="directory" aria-label="搜索项目" placeholder="搜索项目名或目录"
        autoComplete="off" value={query} onChange={e => search(e.target.value)}
        onKeyDown={e => { if (e.key === 'Escape' && !e.nativeEvent.isComposing) search('') }} />
    </div>
    <div className="project-grid">
      {range(undefined, '跨项目全部')}
      {range(null, '独立工作')}
      {projects.filter(p => term || scope === p.id || !history.has(p.id)).map(p => range(p.id, p.name, p.path))}
      {!term && projects.some(p => history.has(p.id) && p.id !== scope) && <details>
        <summary>仅含历史工单的项目</summary>
        {projects.filter(p => history.has(p.id) && p.id !== scope).map(p => range(p.id, p.name, p.path))}
      </details>}
    </div>
    {!desk.projects.length ? <p>还没有项目</p> : !projects.length ? <>
      <p role="status">没有匹配的项目</p>
      <button onClick={() => search('')}>显示全部项目</button>
    </> : term && <p role="status">找到 {projects.length} 个项目，共 {desk.projects.length} 个</p>}
  </aside>
}

function dateLabel(iso: string, today: Date, yesterday: Date) {
  const date = new Date(iso)
  if (date.toDateString() === today.toDateString()) return '今天'
  if (date.toDateString() === yesterday.toDateString()) return '昨天'
  return date.toLocaleDateString('zh-CN')
}

export function WorkLibrary({ desk, mode, scope, register, refresh, openChat, initialQuery }: Props) {
  const { list, view, change } = useReading(shelfLink(mode, scope), initialQuery)
  const { expanded } = view
  const search = mode === 'events' ? { query: view.search.query, phase: '' } : view.search
  const project = desk.projects.find(p => p.id === scope)
  const names = new Map(desk.projects.map(p => [p.id, p.name]))
  const nameOf = (id: Scope) => id === undefined ? '跨项目全部' : id === null ? '独立工作' : names.get(id) ?? `项目 #${id}`
  const tasks = scope === undefined ? desk.tasks : desk.tasks.filter(t => t.projectId === scope)
  const archived = mode === 'archive'
  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  const all = prioritized(tasks).map(row => ({ ...row, date: dateLabel(row.task.createdAt, today, yesterday) }))
  const rows = mode === 'events' ? all : all.filter(r => !!r.task.archivedAt === archived)
  const term = search.query.trim().toLowerCase()
  const matches = rows.filter(({ task, description, phase, date }) => {
    if (search.phase && phase !== search.phase) return false
    if (!term) return true
    return [task.goal, '#' + task.id, nameOf(task.projectId), task.owner, date, phase, description,
      task.context, task.criteria, ...task.teamChanges.map(c => c.name),
      ...task.board.flatMap(e => [e.text, e.answer, e.remainingQuestion]), ...task.runs.map(run => run.executor),
    ].join(' ').toLowerCase().includes(term)
  })
  const filtering = !!(term || search.phase)
  // 归档页保留来源；工作列表只在未归档的父任务下分组。
  const groupRows = archived ? all : rows
  const parentIds = new Set(groupRows.map(row => row.task.id))
  const hits = new Set(matches.map(row => row.task.id))
  const children = new Map<number, typeof rows>()
  let childCount = 0
  for (const row of matches) {
    const parent = row.task.parentTaskId
    if (!parent) continue
    childCount++
    if (!parentIds.has(parent)) continue
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent)!.push(row)
  }
  const roots = groupRows.filter(({ task }) => children.has(task.id) ||
    (hits.has(task.id) && !(task.parentTaskId && parentIds.has(task.parentTaskId))))
  function groupPhase(row: typeof rows[number]) {
    const items = children.get(row.task.id)
    if (!items) return row.phase
    if (items.some(child => child.phase === '待答复')) return '待答复'
    if (['已记录', '待委派', '待推进'].includes(row.phase) && items.some(child => child.phase === '进行中')) return '进行中'
    return row.phase
  }
  function renderRow({ task, phase, description, date }: typeof rows[number], parent?: Task) {
    const items = parent ? [] : children.get(task.id) ?? []
    const summary = internalProgress([task, ...items.map(item => item.task)])
    const questions = items.flatMap(({ task: child }) => waiting(child).filter(q => !q.answer).map(q => ({ child, q })))
    const blocked = items.filter(row => row.phase === '需跟进' || row.phase === '进行中')
    const open = filtering || expanded.includes(task.id)
    return <div className={parent ? 'work-group child' : 'work-group'} key={task.id}>
      <div className="work-row">
        <a data-reading={`task-${task.id}`} href={scope == null ? taskLink(task) : shelfLink('work', scope) + '/' + task.id}>
          <div className="work-meta">
            <span className="work-state" data-phase={phase} data-independent={task.projectId === null}>{phase}</span>
            {task.priority === '高' && <span className="task-priority">优先</span>}
            <span>{nameOf(task.projectId)} · #{task.id}</span><span>{task.owner} 负责</span>
            <time dateTime={task.createdAt} title={time(task.createdAt)}>{date}</time>
            {task.parentTaskId && <span>子任务 · 父任务 #{task.parentTaskId}</span>}
            {archived && !task.archivedAt && <span>父任务未归档</span>}
          </div>
          <h3 aria-label={`${phase} · ${task.goal}`}><strong>{task.goal}</strong> <span aria-hidden="true">↗</span></h3>
          <span className="row-detail">{items.length ? `整体下一步：${familyProgress(task)}` : parent ? familyProgress(task, parent) : description}</span>
          {summary && <span className="row-detail">{summary}</span>}
        </a>
        {hits.has(task.id) && <CancelTask task={task} refresh={refresh} />}
      </div>
      {!!questions.length && <div className="family-requests">
        <strong>{questions.length} 项等你答复</strong>
        {questions.map(({ child, q }) => <a key={q.id} data-reading={`question-${q.id}`} href={taskLink(child, q.runId!)}>
          答复 #{child.id} · {child.goal}：{q.remainingQuestion ?? q.text}
        </a>)}
      </div>}
      {!open && blocked.map(({ task: child, phase, description }) => {
        const handling = activeRuns(child).some(run => !run.slot?.queued && run.transferId && run.agentId === child.ownerAgentId)
        return <div key={child.id} className="family-blocked">
          #{child.id} {child.goal} · {phase === '需跟进' ? `受阻，待${child.owner}跟进`
            : `${handling ? `${child.owner}正在处理 · ` : ''}${description}`}
        </div>
      })}
      {!!items.length && !filtering && <button className="family-toggle" data-reading={`expand-${task.id}`} aria-expanded={open}
        aria-label={`${open ? '收起' : '展开'} ${task.goal}`}
        onClick={() => change({ expanded: open ? expanded.filter(id => id !== task.id) : [...expanded, task.id] })}>
        {open ? '收起' : '展开'} {items.length} 个子任务
      </button>}
      {open && items.map(item => renderRow(item, task))}
    </div>
  }
  function clear() {
    change({ search: { query: '', phase: '' }, category: '', showAll: false })
    list.current?.querySelector<HTMLInputElement>('.filters input')?.focus()
  }
  return <section className="work-library project-picker" ref={list}>
    <header className="work-folio">
      <div><p>{desk.practice === 'active' ? '协作演练' : 'Switchboard'} · 工作室</p><h1>工作</h1></div>
      <div className="filters">
        <input type="search" data-reading="search" aria-label="搜索工作" autoComplete="off"
          placeholder="搜索目标、编号、负责人或黑板摘要" value={search.query}
          onChange={e => change({ search: { ...search, query: e.target.value } })}
          onKeyDown={e => { if (e.key === 'Escape' && !e.nativeEvent.isComposing) change({ search: { ...search, query: '' } }) }} />
        {mode !== 'events' && <select aria-label="按状态筛选" data-reading="phase" value={search.phase}
          onChange={e => change({ search: { ...search, phase: e.target.value } })}>
          <option value="">所有状态</option>
          {phases.map(p => <option key={p}>{p}</option>)}
        </select>}
      </div>
    </header>
    <div className="work-columns">
      <Directory desk={desk} mode={mode} scope={scope} register={register} query={view.directory ?? ''}
        search={directory => change({ directory })} />
      <section className="project-shelf">
        <header className="work-head project-heading">
          <h2 title={project?.path}>{nameOf(scope)}</h2>
          <div className="shelf-tabs" role="group" aria-label={scope === null ? '独立工作视图' : scope === undefined ? '跨项目视图' : '项目视图'}>
            {modes.map(([key, label]) => <a key={key} href={shelfLink(key, scope)} data-reading={`view-${key}`}
              aria-label={key === 'work' ? '工作' : label} aria-current={mode === key ? 'page' : undefined}>{label}</a>)}
            <a href={scope === undefined ? '#artifacts' : `#artifacts/project/${scope ?? 'none'}`}>作品</a>
          </div>
        </header>
        {project && desk.practice !== 'active' && <ProjectResources project={project} tasks={desk.tasks} refresh={refresh} />}
        <section className="library" aria-label={mode === 'events' ? '协作动态' : '工作列表'}>
          {!!matches.length && (mode !== 'events' || filtering || view.category) && <div className="filter-result">
            <p role="status">{filtering && '找到 '}{matches.length - childCount} 件工作 · {childCount} 个子任务</p>
            {(filtering || view.category) && <button onClick={clear}>清除筛选</button>}
          </div>}
          <div className="work-sheet">
            {!matches.length ? <div className="work-empty">
              <p role="status">{filtering ? '没有匹配的工作' : archived ? '还没有归档工作' : mode === 'events' ? '暂无协作动态' : '还没有工作，点击「交代工作」开始。'}</p>
              {filtering && <button onClick={clear}>清除筛选</button>}
            </div> : mode === 'events' ? <Events tasks={matches.map(row => row.task)} nameOf={nameOf} openChat={openChat}
              view={view} change={change} /> : phases.map(phase => {
              const group = roots.filter(row => groupPhase(row) === phase)
              return !!group.length && <section key={phase} className="bucket" data-phase={phase}>
                {group.map(row => renderRow(row))}
              </section>
            })}
          </div>
        </section>
      </section>
    </div>
  </section>
}

function Events({ tasks, nameOf, openChat, view, change }: {
  tasks: Task[]; nameOf: (id: Scope) => string; openChat: Props['openChat']; view: Reading; change: (patch: Partial<Reading>) => void
}) {
  const entries = tasks.flatMap(task => changes(task).map(event => ({ task, event })))
    .filter(({ event }) => !view.category || event.kind === view.category)
    .sort((a, b) => b.event.at.localeCompare(a.event.at))
  function post({ task, event }: typeof entries[number]) {
    const key = `event-${task.id}-${event.key}`
    const href = shelfLink('events', task.projectId) + '/' + task.id + (event.runId ? '/' + event.runId : '')
    const label = <><b>{event.who}</b> {event.action}</>
    return <section className="post" key={key} data-kind={event.kind}>
      <div className="work-meta">{nameOf(task.projectId)} · {task.owner} 负责 · {event.kind}<time>{time(event.at)}</time></div>
      <h3><a className="origin" data-reading={key} href={href}>#{task.id} {task.goal} ↗</a></h3>
      <div>{event.mailId ? <button className="quiet" data-reading={key + '-chat'} onClick={() => openChat({ kind: 'thread', id: event.mailId! })}>{label} ↗</button>
        : event.runId ? <a data-reading={key + '-run'} href={href}>{label} ↗</a> : label}</div>
      {event.text && <p>{event.text}</p>}
    </section>
  }
  return <div className="events">
    <div className="categories" aria-label="按动态筛选">
      {(['', '讨论', '决定', '咨询', '交付', '进展'] as const).map(category => <button key={category} className="quiet"
        data-reading={`category-${category}`} aria-pressed={category === (view.category ?? '')}
        onClick={() => change({ category, showAll: false })}>{category || '全部'}</button>)}
    </div>
    <div className="posts">
      {!entries.length && <p>还没有{view.category}记录</p>}
      {entries.slice(0, historyPreviewSize).map(post)}
      {entries.length > historyPreviewSize && <button className="quiet stream-toggle" data-reading="show-all"
        aria-expanded={!!view.showAll} onClick={() => change({ showAll: !view.showAll })}>
        {view.showAll ? '收起' : `展开全部 ${entries.length} 条`}
      </button>}
      {view.showAll && entries.slice(historyPreviewSize).map(post)}
    </div>
  </div>
}
