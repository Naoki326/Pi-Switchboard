import { useLayoutEffect, useRef, useState } from 'react'
import { Activity, Archive, ArrowLeft, ArrowLeftRight, ChevronRight, FolderPlus, Layers, Search, X } from 'lucide-react'
import type { Desk, Task, Project } from '../src/model.ts'
import { CancelTask } from './CancelTask.tsx'
import { Stream } from './board.tsx'
import { ProjectGit } from './ProjectGit.tsx'
import type { Chat } from './mail.tsx'
import { activeRuns, changes, familyProgress, phases, prioritized, taskLink, waiting } from './work.ts'
import './projects.css'

export type Shelf = 'work' | 'events' | 'archive'
type Reading = { search: { phase: string; query: string }; expanded: number[]; focus?: string; y?: number }
const modes = [
  ['work', '工作', Layers],
  ['events', '动态', Activity],
  ['archive', '归档', Archive],
] as const
const pickerHints = { work: '查看工作、动态和归档', events: '查看协作动态', archive: '查看已归档的工作' }
export function shelfLink(mode: Shelf, projectId: number | null) {
  const key = projectId ?? 'none'
  return mode === 'events' ? '#events/' + key : '#project/' + key + (mode === 'archive' ? '/archive' : '')
}

function FolderArt({ id }: { id: number | null }) {
  if (id === null)
    return (
      <svg viewBox="0 0 78 68" aria-hidden="true" className="folder-art" data-hue="none">
        <g transform="rotate(-8 37 34)">
          <rect x="17" y="6" width="46" height="57" rx="8" fill="var(--back)" />
          <rect x="18" y="5" width="45" height="54" rx="7" fill="var(--front)" />
          <path d="M15 17h9m-9 12h9m-9 12h9m-9 10h9" stroke="var(--back)" strokeWidth="4" strokeLinecap="round" />
          <rect x="31" y="14" width="24" height="18" rx="4" fill="var(--paper)" />
          <path d="M37 20v1m12-1v1m-9 3q3 4 6 0" stroke="var(--back)" strokeWidth="2.5" strokeLinecap="round" fill="none" />
          <path d="M33 40h19m-19 7h11" stroke="var(--paper)" strokeWidth="3" strokeLinecap="round" />
        </g>
        <path d="M65 0q1 10 10 11-9 1-10 11-1-10-10-11 9-1 10-11" fill="#ffbd55" />
      </svg>
    )
  return (
    <svg viewBox="0 0 78 68" aria-hidden="true" className="folder-art" data-hue={id % 5}>
      <path fill="var(--back)" d="M6 18q0-7 7-7h16q3 0 5 3l4 5h24q7 0 7 7v27q0 7-7 7H13q-7 0-7-7Z" />
      <rect x="15" y="18" width="45" height="35" rx="4" fill="var(--paper)" transform="rotate(-10 37 36)" />
      <path d="M22 24l22-4m-21 9 28-5" stroke="var(--front)" strokeWidth="2.6" strokeLinecap="round" />
      <path fill="var(--front)" d="M10 34q1-6 7-6h50q6 0 5 6l-4 20q-1 6-8 6H12q-7 0-6-6Z" />
      <path d="M11 34q1-5 6-5h50q5 0 4 5" fill="none" stroke="white" strokeOpacity=".38" strokeWidth="2" />
      <path d="M27 40v2m19-2v2m-13 3q3.5 5 7 0" stroke="var(--back)" strokeWidth="3.2" fill="none" strokeLinecap="round" />
      <path d="M67 2q1 8 8 9-7 1-8 8-1-7-8-8 7-1 8-9" fill="var(--spark)" />
    </svg>
  )
}

function SearchField({
  label,
  placeholder,
  value,
  change,
}: {
  label: string
  placeholder: string
  value: string
  change: (query: string) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <div className="project-search">
      <label>
        <Search />
        <input
          ref={input}
          data-reading="search"
          autoFocus={window.matchMedia('(pointer: fine)').matches}
          autoComplete="off"
          aria-label={label}
          placeholder={placeholder}
          value={value}
          onChange={(e) => change(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && value && !e.nativeEvent.isComposing) change('')
          }}
        />
      </label>
      {value && (
        <button
          className="quiet"
          aria-label="清空搜索"
          onClick={() => {
            change('')
            input.current?.focus()
          }}
        >
          <X />
        </button>
      )}
    </div>
  )
}

const projectName = (project: Project | null) => project?.name ?? '独立工作'
const directoryKey = (text: string) => text.toLowerCase().replaceAll('\\', '/')

export function ChooseWork({ desk, mode, register }: { desk: Desk; mode: Shelf; register: () => void }) {
  const [query, setQuery] = useState('')
  const counts = new Map<number | null, { work: number; children: number; archive: number }>()
  for (const task of desk.tasks) {
    const count = counts.get(task.projectId) ?? { work: 0, children: 0, archive: 0 }
    count[task.archivedAt ? 'archive' : task.parentTaskId ? 'children' : 'work']++
    counts.set(task.projectId, count)
  }
  const independent = counts.get(null)
  const projects = desk.projects
  const term = directoryKey(query.trim())
  const matches = projects.filter((p) => !term || directoryKey(p.name).includes(term) || directoryKey(p.path).includes(term))
  return (
    <section className="project-picker">
      <header>
        <h1>工作</h1>
        <p>{pickerHints[mode]}</p>
      </header>
      <a className="independent-card" href={shelfLink(mode, null)}>
        <FolderArt id={null} />
        <div>
          <h2>独立工作</h2>
          <p>不依赖项目的调研、讨论和日常事务</p>
        </div>
        <span>
          {independent?.work ?? 0} 件工作{!!independent?.children && ` · ${independent.children} 个子任务`} · {independent?.archive ?? 0} 件归档
        </span>
        <ChevronRight />
      </a>
      <header className="line">
        <h2 className="flex">项目工作</h2>
        {desk.practice !== 'active' && (
          <button onClick={register}>
            <FolderPlus />
            登记项目
          </button>
        )}
      </header>
      {!!projects.length && <SearchField label="搜索项目" placeholder="搜索项目名或目录" value={query} change={setQuery} />}
      {term && (
        <p role="status">
          找到 {matches.length} 个项目，共 {projects.length} 个
        </p>
      )}
      <div className="project-grid">
        {matches.map((p) => {
          const id = p.id
          const { work, children, archive } = counts.get(id) ?? { work: 0, children: 0, archive: 0 }
          return (
            <a key={id} href={shelfLink(mode, id)} className="project-card" title={p.path}>
              <FolderArt id={id} />
              <strong title={p.name}>{p.name}</strong>
              <span className="project-path cut">
                <bdi dir="ltr">{p.path}</bdi>
              </span>
              <footer>
                <span>{work} 件工作{!!children && ` · ${children} 个子任务`}</span>
                {archive > 0 && <span>{archive} 件归档</span>}
                <ChevronRight />
              </footer>
            </a>
          )
        })}
      </div>
      {!!projects.length && !matches.length && (
        <div className="welcome panel">
          <p>没有匹配的项目</p>
          <button onClick={() => setQuery('')}>显示全部项目</button>
        </div>
      )}
      {!projects.length && (
        <div className="welcome panel">
          <FolderArt id={1} />
          <h2>还没有项目</h2>
          <p>登记本机目录后，就可以按项目安排文件调查。</p>
        </div>
      )}
    </section>
  )
}

export function ProjectShelf({
  practice,
  project,
  mode,
  tasks,
  refresh,
  openChat,
}: {
  project: Project | null
  practice: boolean
  mode: Shelf
  tasks: Task[]
  refresh: () => Promise<void>
  openChat: (chat: Chat) => void
}) {
  const id = project?.id ?? null
  const archive = tasks.filter((t) => t.archivedAt).length
  return (
    <section className="project-shelf">
      <header className="project-heading">
        <FolderArt id={id} />
        <h1 title={project?.path}>{projectName(project)}</h1>
        <p>{project?.path ?? '无需项目也能调研、协作和交付，不读取本地文件。'}</p>
        <a href={mode === 'work' ? '#desk' : '#' + mode} className="project-switch">
          {project ? <ArrowLeftRight /> : <ArrowLeft />}
          {project ? '切换项目' : '返回工作'}
        </a>
      </header>
      <div className="shelf-tabs" role="group" aria-label={project ? '项目视图' : '独立工作视图'}>
        {modes.map(([key, label, Icon]) => (
          <a key={key} href={shelfLink(key, id)} aria-current={mode === key ? 'page' : undefined}>
            <Icon />
            {label}
            {key !== 'events' && !tasks.some(t => t.parentTaskId && !!t.archivedAt === (key === 'archive')) &&
              <small aria-hidden="true">{key === 'archive' ? archive : tasks.length - archive}</small>}
          </a>
        ))}
        {project && !practice && <ProjectGit project={project} />}
      </div>
      {mode === 'events' ? (
        <div className="events panel">
          <Stream
            entries={tasks
              .flatMap((task) => changes(task).map((change) => ({ task, change })))
              .sort((a, b) => b.change.at.localeCompare(a.change.at))}
            openChat={openChat}
            global
          />
        </div>
      ) : (
        <Library independent={!project} tasks={tasks} archived={mode === 'archive'} refresh={refresh} />
      )}
    </section>
  )
}

function Library({
  independent,
  tasks,
  archived,
  refresh,
}: {
  independent: boolean
  tasks: Task[]
  archived: boolean
  refresh: () => Promise<void>
}) {
  const list = useRef<HTMLElement>(null)
  const key = 'library:' + location.pathname + location.hash
  const [reading] = useState<Reading>(() => JSON.parse(sessionStorage.getItem(key) ?? 'null') ?? {
    search: { query: '', phase: '' }, expanded: [],
  })
  const [search, filter] = useState(reading.search)
  const [expanded, expand] = useState(reading.expanded)
  useLayoutEffect(() => {
    const route = location.hash
    const container = list.current!
    if (reading.focus) {
      const target = [...container.querySelectorAll<HTMLElement>('[data-reading]')]
        .find(el => el.dataset.reading === reading.focus)
      target?.focus({ preventScroll: true })
    }
    if (reading.y !== undefined) window.scrollTo(0, reading.y)
    function remember() {
      if (location.hash !== route) return
      const focused = document.activeElement as HTMLElement
      if (container.contains(focused)) reading.focus = focused.dataset.reading
      reading.y = window.scrollY
      sessionStorage.setItem(key, JSON.stringify(reading))
    }
    container.addEventListener('focusin', remember)
    window.addEventListener('scroll', remember)
    window.addEventListener('pagehide', remember)
    return () => {
      container.removeEventListener('focusin', remember)
      window.removeEventListener('scroll', remember)
      window.removeEventListener('pagehide', remember)
    }
  }, [])
  useLayoutEffect(() => {
    Object.assign(reading, { search, expanded })
    sessionStorage.setItem(key, JSON.stringify(reading))
  }, [search, expanded])
  const visiblePhases = phases.filter((p) => p !== (independent ? '待委派' : '已记录'))
  const all = prioritized(tasks)
  const rows = all.filter(r => !!r.task.archivedAt === archived)
  const term = search.query.trim().toLowerCase()
  const matches = rows.filter((r) => {
    if (search.phase && r.phase !== search.phase) return false
    if (!term) return true
    return [
      r.title,
      r.phase,
      r.description,
      r.task.owner,
      ...r.task.teamChanges.map(c => c.name),
      r.task.context,
      r.task.criteria,
      '#' + r.task.id,
      ...r.task.board.flatMap((e) => [e.text, e.answer]),
      ...r.task.runs.map((run) => run.executor),
    ]
      .join(' ')
      .toLowerCase()
      .includes(term)
  })
  const filtering = !!(term || search.phase)
  const byId = new Map(all.map(row => [row.task.id, row]))
  const hits = new Set(matches.map(row => row.task.id))
  const children = new Map<number, typeof rows>()
  let childCount = 0
  for (const row of matches) {
    const parent = row.task.parentTaskId
    if (!parent) continue
    childCount++
    if (!byId.has(parent)) continue
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent)!.push(row)
  }
  const roots = all.filter(({ task }) => children.has(task.id) ||
    (hits.has(task.id) && !(task.parentTaskId && byId.has(task.parentTaskId))))
  function groupPhase(row: typeof rows[number]) {
    const items = children.get(row.task.id)
    if (!items) return row.phase
    if (items.some(child => child.phase === '待答复')) return '待答复'
    if (['已记录', '待委派', '待推进'].includes(row.phase) && items.some(child => child.phase === '进行中')) return '进行中'
    return row.phase
  }
  function renderRow({ task, phase, description }: typeof rows[number], parent?: Task) {
    const items = children.get(task.id) ?? []
    const questions = items.flatMap(({ task: child }) => waiting(child).filter(q => !q.answer).map(q => ({ child, q })))
    const blocked = items.filter(row => row.phase === '需跟进' || row.phase === '进行中')
    const open = filtering || expanded.includes(task.id)
    return <div className={parent ? 'work-group child' : 'work-group'} key={task.id}>
      <div className="work-row">
        <a data-reading={`task-${task.id}`} href={task.projectId === null ? taskLink(task) : shelfLink('work', task.projectId) + '/' + task.id}>
          <span className="flex">
            <strong>{task.goal}</strong>
            <span className="row-detail">
              {task.archivedAt && !archived && '父任务已归档 · '}
              {!task.archivedAt && archived && '父任务未归档 · '}
              {task.parentTaskId && `${parent ? '' : '子任务 · '}${phase} · `}
              {task.owner} 负责 ·{' '}
              {items.length ? `整体下一步：${familyProgress(task)}` : parent ? familyProgress(task, parent) : description}
            </span>
          </span>
          <small>{task.priority === '高' && <span className="task-priority">优先</span>} #{task.id}</small>
          <ChevronRight />
        </a>
        {phase === '需跟进' && hits.has(task.id) && <CancelTask task={task} refresh={refresh} />}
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
        onClick={() => expand(open ? expanded.filter(id => id !== task.id) : [...expanded, task.id])}>
        <ChevronRight />{items.length} 个子任务
      </button>}
      {open && items.map(item => renderRow(item, task))}
    </div>
  }
  return (
    <section ref={list} className="library" aria-label="工作列表">
      <div className="filters">
        <SearchField
          label="搜索工作"
          placeholder={archived ? '搜索归档工作' : '搜索目标、成员或黑板内容'}
          value={search.query}
          change={(query) => filter({ ...search, query })}
        />
        <select
          aria-label="按状态筛选" data-reading="phase"
          data-active={!!search.phase}
          value={search.phase}
          onChange={(e) => filter({ ...search, phase: e.target.value })}
        >
          <option value="">所有状态</option>
          {visiblePhases.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </select>
      </div>
      {!!matches.length && <p role="status">{filtering && '找到 '}{matches.length - childCount} 件工作 · {childCount} 个子任务</p>}
      {(filtering || !rows.length) && (
        <div className={matches.length ? 'filter-result' : 'welcome panel'}>
          {rows.length ? (
            !matches.length && <p role="status">没有匹配的工作</p>
          ) : (
            <>
              {archived ? <Archive /> : <Layers />}
              <p>{archived ? '还没有归档工作' : '还没有工作，点击「交代工作」开始。'}</p>
            </>
          )}
          {filtering && <button onClick={() => filter({ query: '', phase: '' })}>清除筛选</button>}
        </div>
      )}
      {visiblePhases.map((phase) => {
        const group = roots.filter((r) => groupPhase(r) === phase)
        return (
          group.length > 0 && (
            <section key={phase} className="bucket" data-phase={phase}>
              <h2>
                {phase} {group.every(row => hits.has(row.task.id)) && <small>{group.length}</small>}
              </h2>
              <div className="panel">
                {group.map(row => renderRow(row))}
              </div>
            </section>
          )
        )
      })}
    </section>
  )
}
