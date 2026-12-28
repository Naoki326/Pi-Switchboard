import { ArrowLeft, ArrowRight, Archive, FolderPlus, Search, Activity, Layers, ChevronRight } from 'lucide-react'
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

function FolderArt({ id }: { id: number }) {
  return (
    <svg viewBox="0 0 78 68" aria-hidden="true" className="folder-art" data-hue={id % 5}>
      <path fill="var(--back)" d="M6 18q0-7 7-7h16q3 0 5 3l4 5h24q7 0 7 7v27q0 7-7 7H13q-7 0-7-7Z" />
      <rect x="15" y="18" width="45" height="35" rx="4" fill="white" transform="rotate(-10 37 36)" />
      <path d="M22 24l22-4m-21 9 28-5" stroke="var(--front)" strokeWidth="2.6" strokeLinecap="round" />
      <path fill="var(--front)" d="M10 34q1-6 7-6h50q6 0 5 6l-4 20q-1 6-8 6H12q-7 0-6-6Z" />
      <path d="M28 41v2m17-2v2m-12 2q3.5 5 7 0" stroke="var(--back)" strokeWidth="3" fill="none" strokeLinecap="round" />
      <path d="M67 2q1 8 8 9-7 1-8 8-1-7-8-8 7-1 8-9" fill="var(--back)" />
    </svg>
  )
}

export function ChooseProject({ desk, mode, register }: { desk: Desk; mode: Shelf; register: () => void }) {
  const groups: (Project | null)[] = [...desk.projects]
  if (desk.tasks.some((t) => t.projectId === null)) groups.push(null)
  return (
    <section className="project-picker">
      <header className="line">
        <h1 className="flex">{labels[mode]}</h1>
        {desk.practice !== 'active' && (
          <button onClick={register}>
            <FolderPlus />
            登记项目
          </button>
        )}
      </header>
      <p>选择一个项目，查看{mode === 'events' ? '协作动态' : mode === 'archive' ? '已归档的工作' : '项目里的工作'}。</p>
      <div className="project-grid">
        {groups.map((p) => {
          const id = p?.id ?? null
          const tasks = desk.tasks.filter((t) => t.projectId === id)
          const archived = tasks.filter((t) => t.archivedAt).length
          return (
            <a key={id ?? 'none'} href={shelfLink(mode, id)} className="project-card">
              <FolderArt id={id ?? 0} />
              <strong>{p?.name ?? '未关联项目'}</strong>
              <span title={p?.path}>{p ? <bdi>{p.path}</bdi> : '还没有选择工作目录的事项'}</span>
              <footer>
                {tasks.length - archived} 件工作{archived > 0 && ' · ' + archived + ' 件归档'}
                <ChevronRight />
              </footer>
            </a>
          )
        })}
      </div>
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
  return (
    <section className="project-shelf">
      <a href={mode === 'events' ? '#events' : '#desk'}>
        <ArrowLeft />
        切换项目
      </a>
      <header className="line">
        <FolderArt id={id ?? 0} />
        <h1 className="flex" title={project?.path}>
          {project?.name ?? '未关联项目'}
        </h1>
      </header>
      <div className="shelf-tabs">
        {modes.map(([key, label, Icon]) => (
          <a key={key} href={shelfLink(key, id)} aria-current={mode === key ? 'page' : undefined}>
            <Icon />
            {label}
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
  const matches = rows.filter(
    (r) =>
      (!search.phase || r.phase === search.phase) &&
      [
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
        .includes(search.query.trim().toLowerCase()),
  )
  return (
    <section className="library">
      <div className="filters">
        <label>
          <Search />
          <input
            autoFocus={window.matchMedia('(pointer: fine)').matches}
            aria-label="搜索工作"
            placeholder="搜索目标、成员或黑板内容"
            value={search.query}
            onChange={(e) => filter({ ...search, query: e.target.value })}
          />
        </label>
        <select aria-label="按状态筛选" value={search.phase} onChange={(e) => filter({ ...search, phase: e.target.value })}>
          <option value="">所有状态</option>
          {phases.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </select>
      </div>
      {!matches.length && (
        <div className="welcome panel">
          {rows.length ? (
            <>
              <p>没有匹配的工作</p>
              <button onClick={() => filter({ query: '', phase: '' })}>清除筛选</button>
            </>
          ) : (
            <p>{archived ? '还没有归档工作' : '还没有工作，点击「交代工作」开始。'}</p>
          )}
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
                      <span className="cut">{description}</span>
                    </span>
                    <small>
                      {task.priority === '高' && '优先 · '}#{task.id}
                    </small>
                    <ArrowRight />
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
