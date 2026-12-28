import { useRef, useState } from 'react'
import { Activity, Archive, ArrowLeftRight, ChevronRight, FolderPlus, Layers, Search, X } from 'lucide-react'
import type { Desk, Task, Project } from '../src/model.ts'
import { Stream } from './board.tsx'
import type { Chat } from './mail.tsx'
import { changes, phases, prioritized, taskLink } from './work.ts'
import './projects.css'

export type Shelf = 'work' | 'events' | 'archive'
export type Filter = { phase: string; query: string }
const modes = [
  ['work', '工作', Layers],
  ['events', '动态', Activity],
  ['archive', '归档', Archive],
] as const
const labels = { work: '工作', events: '动态', archive: '归档' }
export function shelfLink(mode: Shelf, projectId: number | null) {
  const key = projectId ?? 'none'
  return mode === 'events' ? '#events/' + key : '#project/' + key + (mode === 'archive' ? '/archive' : '')
}

function FolderArt({ id }: { id: number | null }) {
  return (
    <svg viewBox="0 0 78 68" aria-hidden="true" className="folder-art" data-hue={id === null ? 'none' : id % 5}>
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

const projectName = (project: Project | null) => project?.name ?? '未关联项目'
const directoryKey = (text: string) => text.toLowerCase().replaceAll('\\', '/')

export function ChooseProject({ desk, mode, register }: { desk: Desk; mode: Shelf; register: () => void }) {
  const [query, setQuery] = useState('')
  const counts = new Map<number | null, { work: number; archive: number }>()
  for (const task of desk.tasks) {
    const count = counts.get(task.projectId) ?? { work: 0, archive: 0 }
    count[task.archivedAt ? 'archive' : 'work']++
    counts.set(task.projectId, count)
  }
  const groups: (Project | null)[] = [...desk.projects]
  if (counts.has(null)) groups.push(null)
  const term = directoryKey(query.trim())
  const matches = groups.filter(
    (p) => !term || directoryKey(projectName(p)).includes(term) || (p && directoryKey(p.path).includes(term)),
  )
  return (
    <section className="project-picker">
      <header className="line">
        <div className="flex">
          <h1>{labels[mode]}</h1>
          {!!groups.length && (
            <p role="status">
              {term
                ? `找到 ${matches.length} 项，共 ${groups.length} 项`
                : `选择项目，查看${mode === 'events' ? '协作动态' : mode === 'archive' ? '已归档的工作' : '工作列表'}。`}
            </p>
          )}
        </div>
        {desk.practice !== 'active' && (
          <button onClick={register}>
            <FolderPlus />
            登记项目
          </button>
        )}
      </header>
      {!!groups.length && (
        <SearchField label="搜索项目" placeholder="搜索项目名或目录" value={query} change={setQuery} />
      )}
      <div className="project-grid">
        {matches.map((p) => {
          const id = p?.id ?? null
          const { work, archive } = counts.get(id) ?? { work: 0, archive: 0 }
          return (
            <a key={id ?? 'none'} href={shelfLink(mode, id)} className="project-card" title={p?.path}>
              <FolderArt id={id} />
              <strong title={projectName(p)}>{projectName(p)}</strong>
              <span className="project-path cut">
                <bdi dir="ltr">{p?.path ?? '还没有选择工作目录的事项'}</bdi>
              </span>
              <footer>
                <span>{work} 件工作</span>
                {archive > 0 && <span>{archive} 件归档</span>}
                <ChevronRight />
              </footer>
            </a>
          )
        })}
      </div>
      {!!groups.length && !matches.length && (
        <div className="welcome panel">
          <p>没有匹配的项目</p>
          <button onClick={() => setQuery('')}>显示全部项目</button>
        </div>
      )}
      {!groups.length && (
        <div className="welcome panel">
          <FolderArt id={1} />
          <h2>还没有项目</h2>
          <p>登记本机目录，或先交代一件工作。</p>
        </div>
      )}
    </section>
  )
}

export function ProjectShelf({
  project,
  mode,
  tasks,
  search,
  filter,
  openChat,
}: {
  project: Project | null
  mode: Shelf
  tasks: Task[]
  search: Filter
  filter: (v: Filter) => void
  openChat: (chat: Chat) => void
}) {
  const id = project?.id ?? null
  const archive = tasks.filter((t) => t.archivedAt).length
  return (
    <section className="project-shelf">
      <header className="project-heading">
        <FolderArt id={id} />
        <h1 title={project?.path}>{projectName(project)}</h1>
        <p>{project?.path ?? '还没有选择工作目录的事项'}</p>
        <a href={mode === 'work' ? '#desk' : '#' + mode} className="project-switch">
          <ArrowLeftRight />
          切换项目
        </a>
      </header>
      <div className="shelf-tabs" role="group" aria-label="项目视图">
        {modes.map(([key, label, Icon]) => (
          <a key={key} href={shelfLink(key, id)} aria-current={mode === key ? 'page' : undefined}>
            <Icon />
            {label}
            {key !== 'events' && (
              <small aria-hidden="true">{key === 'archive' ? archive : tasks.length - archive}</small>
            )}
          </a>
        ))}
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
        <Library tasks={tasks} archived={mode === 'archive'} search={search} filter={filter} />
      )}
    </section>
  )
}

function Library({
  tasks,
  archived,
  search,
  filter,
}: {
  tasks: Task[]
  archived: boolean
  search: Filter
  filter: (v: Filter) => void
}) {
  const rows = prioritized(tasks.filter((t) => !!t.archivedAt === archived))
  const term = search.query.trim().toLowerCase()
  const matches = rows.filter((r) => {
    if (search.phase && r.phase !== search.phase) return false
    if (!term) return true
    return [
      r.title,
      r.description,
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
  const filtering = term || search.phase
  return (
    <section className="library">
      <div className="filters">
        <SearchField
          label="搜索工作"
          placeholder={archived ? '搜索归档工作' : '搜索目标、成员或黑板内容'}
          value={search.query}
          change={(query) => filter({ ...search, query })}
        />
        <select
          aria-label="按状态筛选"
          data-active={!!search.phase}
          value={search.phase}
          onChange={(e) => filter({ ...search, phase: e.target.value })}
        >
          <option value="">所有状态</option>
          {phases.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </select>
      </div>
      {(filtering || !rows.length) && (
        <div className={matches.length ? 'filter-result' : 'welcome panel'}>
          {rows.length ? (
            <p role="status">{matches.length ? `找到 ${matches.length} 件，共 ${rows.length} 件` : '没有匹配的工作'}</p>
          ) : (
            <>
              {archived ? <Archive /> : <Layers />}
              <p>{archived ? '还没有归档工作' : '还没有工作，点击「交代工作」开始。'}</p>
            </>
          )}
          {filtering && <button onClick={() => filter({ query: '', phase: '' })}>清除筛选</button>}
        </div>
      )}
      {phases.map((phase) => {
        const group = matches.filter((r) => r.phase === phase)
        return (
          group.length > 0 && (
            <section key={phase} className="bucket" data-phase={phase}>
              <h2>
                {phase} <small>{group.length}</small>
              </h2>
              <div className="panel">
                {group.map(({ task, description }) => (
                  <a
                    key={task.id}
                    href={task.projectId === null ? taskLink(task) : shelfLink('work', task.projectId) + '/' + task.id}
                  >
                    <span className="flex">
                      <strong>{task.goal}</strong>
                      <span className="cut" title={description}>
                        {description}
                      </span>
                    </span>
                    <small>
                      {task.priority === '高' && <span className="task-priority">优先</span>} #{task.id}
                    </small>
                    <ChevronRight />
                  </a>
                ))}
              </div>
            </section>
          )
        )
      })}
    </section>
  )
}
