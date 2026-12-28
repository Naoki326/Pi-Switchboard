import { createRoot } from 'react-dom/client'
import { useEffect, useRef, useState } from 'react'
import {
  Activity,
  ArrowRight,
  Sun,
  MessageCircle,
  PanelRightClose,
  X,
  FlaskConical,
  FolderPlus,
  Layers,
  PanelsTopLeft,
  Plus,
  Search,
  Users,
} from 'lucide-react'
import type { Desk, Task } from '../src/model.ts'
import './app.css'
import { api, EditorDialog, type Editor } from './forms.tsx'
import { Conversations, type Chat, useMail } from './mail.tsx'
import { attentionCount, Today } from './today.tsx'
import { OpenSharedWork } from './share.tsx'
import { Board, Stream } from './board.tsx'
import { changes, phases, prioritized, statuses, taskLink, time } from './work.ts'

type Props = { desk: Desk; edit: (editor: Editor) => void }
const readRoute = () => location.hash.slice(1).split('/')
const nav = [
  ['home', '我的一天', Sun],
  ['desk', '工作', Layers],
  ['events', '动态', Activity],
  ['agents', '团队', Users],
] as const

const compact = window.matchMedia('(max-width: 980px)')
function chatLink([, key, agent]: string[]): Chat {
  if (key === 'new' && Number(agent)) return { kind: 'person', id: Number(agent) }
  return Number(key) ? { kind: 'thread', id: Number(key) } : { kind: 'people' }
}

function App() {
  const [desk, update] = useState<Desk>()
  const [[view, key, sub, detail], navigate] = useState(readRoute)
  const [editor, edit] = useState<Editor>()
  const [error, fail] = useState('')
  const [search, filter] = useState({ query: '', phase: '', project: '' })
  const mail = useMail()
  const [chat, select] = useState<Chat>(() => (view === 'mail' ? chatLink(readRoute()) : { kind: 'people' }))
  const [narrow, resize] = useState(compact.matches)
  const [folded, fold] = useState(false)
  const [overlay, cover] = useState(view === 'mail')
  const shown = narrow ? overlay : !folded
  const panel = useRef<HTMLElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const scrollToBoard = useRef(false)
  function openChat(next: Chat) {
    if (next.kind === 'thread' && !mail.letters?.some((m) => m.id === next.id)) mail.reload()
    select(next)
    fold(false)
    cover(compact.matches)
  }
  function hideChat() {
    if (!compact.matches) fold(true)
    cover(false)
    toggle.current?.focus({ preventScroll: true })
  }
  useEffect(() => {
    const change = () => {
      resize(compact.matches)
      cover(false)
    }
    compact.addEventListener('change', change)
    return () => compact.removeEventListener('change', change)
  }, [])
  useEffect(() => {
    if (narrow && overlay) panel.current?.focus({ preventScroll: true })
  }, [narrow, overlay, !!desk])
  const revision = useRef(0)
  async function refresh() {
    const seq = ++revision.current
    try {
      const latest: Desk = await api('/desk')
      if (seq === revision.current) {
        update(latest)
        fail('')
      }
    } catch (e) {
      if (seq === revision.current) fail('工作区未同步，正在重连。' + String(e))
    }
  }
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    let mounted = true
    async function poll() {
      await refresh()
      if (mounted) timer = setTimeout(poll, 1500)
    }
    const change = () => {
      const route = readRoute()
      if (route[0] === 'mail') {
        openChat(chatLink(route))
      } else {
        cover(false)
        if (!scrollToBoard.current) window.scrollTo(0, 0)
      }
      navigate(route)
      edit(undefined)
    }
    window.addEventListener('hashchange', change)
    window.addEventListener('focus', refresh)
    void poll()
    return () => {
      mounted = false
      clearTimeout(timer)
      window.removeEventListener('hashchange', change)
      window.removeEventListener('focus', refresh)
    }
  }, [])
  const tasks = desk?.tasks ?? []
  const archived = view === 'archive'
  const scoped = view === 'project'
  const id = Number(scoped ? sub : key)
  const index = (view === 'desk' || scoped || archived) && !id
  const isWork = !!id && ['home', 'desk', 'project', 'archive'].includes(view)
  const active = view === 'agents' || view === 'events' ? view : index || isWork ? 'desk' : 'home'
  const list = prioritized(tasks.filter((t) => !t.archivedAt))
  const current = isWork ? tasks.find((t) => t.id === id) : undefined
  const project = desk?.projects.find(
    (p) => p.id === (scoped ? Number(key) : (current?.projectId ?? (index ? Number(search.project) : undefined))),
  )
  function openSharedWork(taskId: number, created: boolean) {
    cover(false)
    const target = '#desk/' + taskId
    if (!created && current?.id === taskId) {
      document.querySelector('.blackboard')?.scrollIntoView()
      return
    }
    scrollToBoard.current = !created
    location.hash = target
  }
  useEffect(() => {
    if (current && scrollToBoard.current) {
      scrollToBoard.current = false
      document.querySelector('.blackboard')?.scrollIntoView()
    }
  }, [current?.id])
  useEffect(() => {
    function move(e: KeyboardEvent) {
      if (
        (narrow && overlay) ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        document.querySelector('dialog[open]') ||
        (e.target as HTMLElement).closest('input,select,textarea,button,[contenteditable]')
      )
        return
      if (e.key === '/') {
        e.preventDefault()
        if (!index) location.hash = 'desk'
        else document.querySelector<HTMLInputElement>('.filters input')?.focus()
        return
      }
      if (!current || !['j', 'k'].includes(e.key)) return
      const next = list[list.findIndex((r) => r.task === current) + (e.key === 'j' ? 1 : -1)]
      if (next) location.hash = taskLink(next.task)
    }
    window.addEventListener('keydown', move)
    return () => window.removeEventListener('keydown', move)
  }, [current, list, index, narrow, overlay])
  if (!desk) return <main>{error || '正在读取工作区…'}</main>
  const practice = desk.practice === 'active'
  const newTask = () => edit({ kind: 'task' })
  const next = list.find((r) => r.task !== current && r.rank < 4)
  const count = attentionCount(tasks)
  const back = archived || current?.archivedAt ? '#archive' : scoped ? '#project/' + key : '#desk'
  return (
    <>
      <header className="mast" inert={narrow && overlay}>
        <div className="wrap">
          <a className="brand" href="#home">
            <PanelsTopLeft />
            Switchboard
          </a>
          {current && (
            <a className="current-title cut" href={taskLink(current)}>
              {current.goal}
            </a>
          )}
          {desk.practice && (
            <a className="lab" href={practice ? '../' : './practice/'}>
              <FlaskConical />
              {practice ? '退出演练' : '协作演练'}
            </a>
          )}
          <button className="primary" onClick={newTask}>
            <Plus />
            交代工作
          </button>
        </div>
      </header>
      <div className="wrap office" data-side={shown}>
        <main inert={narrow && overlay}>
          {error && <div role="alert">{error}</div>}
          {practice ? <Practice desk={desk} refresh={refresh} /> : desk.lab && <p className="notice">隔离环境 · 模拟模型</p>}
          {active === 'home' ? (
            <Today desk={desk} refresh={refresh} letters={mail.letters ?? []} openChat={openChat} create={newTask} />
          ) : active === 'agents' ? (
            <Team desk={desk} edit={edit} id={id} openChat={openChat} />
          ) : active === 'events' ? (
            <Events desk={desk} openChat={openChat} />
          ) : index ? (
            <Library
              desk={desk}
              edit={edit}
              search={search}
              filter={filter}
              scope={scoped ? key : undefined}
              archived={archived}
            />
          ) : current ? (
            <Board
              key={current.id}
              desk={desk}
              task={current}
              runId={scoped ? detail : sub}
              refresh={refresh}
              edit={edit}
              back={back}
              openChat={openChat}
              next={next}
            />
          ) : (
            <section className="welcome panel">
              <h1>找不到这项工作</h1>
              <a href="#desk">查看全部工作</a>
            </section>
          )}
        </main>
        <aside
          ref={panel}
          tabIndex={-1}
          className="companion"
          aria-label="同事与对话"
          hidden={!shown}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !document.querySelector('dialog[open]')) hideChat()
          }}
          onClick={(e) => {
            if ((e.target as HTMLElement).closest('a[href^="#"]')) cover(false)
          }}
        >
          <header>
            <h2>同事与对话</h2>
            <button className="quiet" aria-label="收起对话" onClick={hideChat}>
              {narrow ? <X /> : <PanelRightClose />}
            </button>
          </header>
          <OpenSharedWork.Provider value={openSharedWork}>
            <Conversations desk={desk} refresh={refresh} mail={mail} chat={chat} select={select} />
          </OpenSharedWork.Provider>
        </aside>
      </div>
      <nav className="dock" aria-label="个人工作栏" inert={narrow && overlay}>
        {nav.map(([path, name, Icon]) => (
          <a key={path} href={'#' + path} aria-current={path === active ? 'page' : undefined}>
            <Icon />
            {name}
            {path === 'home' && count > 0 && <b title={count + ' 件工作需要关注'}>{count}</b>}
          </a>
        ))}
        <button ref={toggle} aria-expanded={shown} onClick={() => (shown ? hideChat() : openChat(chat))}>
          <MessageCircle />
          对话
        </button>
      </nav>
      {editor && (
        <EditorDialog
          editor={editor}
          desk={desk}
          project={project}
          refresh={refresh}
          close={() => edit(undefined)}
          saved={(route) => {
            edit(undefined)
            location.hash = route
          }}
        />
      )}
    </>
  )
}

type Filter = { phase: string; query: string; project: string }
function Library({
  desk,
  edit,
  archived,
  scope,
  search,
  filter,
}: Props & {
  archived: boolean
  scope?: string
  search: Filter
  filter: (v: Filter) => void
}) {
  const project = scope ?? search.project
  const rows = prioritized(
    desk.tasks.filter((t) => !!t.archivedAt === archived && (!project || t.projectId === Number(project))),
  )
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
      <div className="line page-head">
        <h1 className="flex">{archived ? '已归档' : '全部工作'}</h1>
        <a href={archived ? '#desk' : '#archive'}>{archived ? '返回工作' : '查看归档'}</a>
        {desk.practice !== 'active' && (
          <button onClick={() => edit({ kind: 'project' })}>
            <FolderPlus />
            登记项目
          </button>
        )}
      </div>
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
        <select
          aria-label="按项目筛选"
          value={project}
          onChange={(e) => {
            filter({ ...search, project: e.target.value })
            if (scope) location.hash = 'desk'
          }}
        >
          <option value="">全部项目</option>
          {desk.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <select aria-label="按状态筛选" value={search.phase} onChange={(e) => filter({ ...search, phase: e.target.value })}>
          <option value="">所有状态</option>
          {phases.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </select>
      </div>
      {!matches.length && (
        <div className="welcome">
          <p>没有匹配的工作</p>
          <button
            onClick={() => {
              filter({ query: '', phase: '', project: '' })
              if (scope) location.hash = 'desk'
            }}
          >
            清除筛选
          </button>
        </div>
      )}
      {phases.map((phase) => {
        const group = matches.filter((r) => r.phase === phase)
        return (
          group.length > 0 && (
            <section key={phase} className="bucket">
              <h2>
                {phase} <small>{group.length}</small>
              </h2>
              <div className="panel">
                {group.map(({ task, description }) => (
                  <a
                    key={task.id}
                    href={archived ? '#archive/' + task.id : scope ? `#project/${scope}/${task.id}` : taskLink(task)}
                  >
                    <span className="flex">
                      <strong>{task.goal}</strong>
                      <span className="cut">{description}</span>
                    </span>
                    <small>
                      {task.priority === '高' && '优先 · '}
                      {desk.projects.find((p) => p.id === task.projectId)?.name}　#{task.id}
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

function Events({ desk, openChat }: { desk: Desk; openChat: (chat: Chat) => void }) {
  const [project, choose] = useState('')
  const updates = desk.tasks
    .filter((t) => !project || t.projectId === Number(project))
    .flatMap((task) => changes(task).map((change) => ({ task, change })))
    .sort((a, b) => b.change.at.localeCompare(a.change.at))
  return (
    <section className="events">
      <div className="line page-head">
        <h1 className="flex">协作动态</h1>
        <select aria-label="按项目筛选" value={project} onChange={(e) => choose(e.target.value)}>
          <option value="">全部项目</option>
          {desk.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>
      <Stream entries={updates} openChat={openChat} global />
    </section>
  )
}

function Team({ desk, edit, id, openChat }: Props & { id: number; openChat: (chat: Chat) => void }) {
  return (
    <section className="team">
      <div className="line page-head">
        <h1 className="flex">团队</h1>
        {desk.practice !== 'active' && (
          <button onClick={() => edit({ kind: 'agent' })}>
            <Plus />
            添加成员
          </button>
        )}
      </div>
      {!desk.agents.length && <p>添加成员后，可以先单独聊聊，也可以请对方调查一件工作。</p>}
      {desk.agents
        .toSorted((a, b) => Number(b.id === id) - Number(a.id === id))
        .map((a) => {
          const jobs = desk.tasks
            .flatMap((task) => task.runs.filter((r) => r.agentId === a.id).map((run) => ({ task, run })))
            .sort((a, b) => b.run.startedAt.localeCompare(a.run.startedAt))
          const planned = desk.tasks.filter((t) => t.agentId === a.id && !t.archivedAt && !t.runs.length)
          const live = jobs.filter((j) => j.run.status === 'running')
          const past = jobs.filter((j) => j.run.status !== 'running')
          const row = ({ task, run }: (typeof jobs)[number]) => (
            <a className="line" key={run.id} href={taskLink(task, run.id)}>
              {task.goal}
              <small>
                {task.board.some((e) => e.kind === 'question' && e.runId === run.id) ? '提出问题' : statuses[run.status]} ·{' '}
                {time(run.startedAt)}
              </small>
            </a>
          )
          return (
            <section key={a.id} className="panel person">
              <div className="line">
                <h2>{a.name}</h2>
                <small>{live.length ? `${live.length} 项调查中` : '没有进行中的调查'}</small>
                <button className="end" onClick={() => openChat({ kind: 'person', id: a.id })}>
                  <MessageCircle />
                  单独聊聊
                </button>
                {desk.practice !== 'active' && <button onClick={() => edit({ kind: 'agent', agent: a })}>编辑 Agent</button>}
              </div>
              <p>{a.role}</p>
              <small>
                {a.provider} / {a.model}
              </small>
              {live.map(row)}
              {planned.map((t) => (
                <a className="line" key={t.id} href={taskLink(t)}>
                  {t.goal}
                  <small>计划委派</small>
                </a>
              ))}
              {!!past.length && (
                <details>
                  <summary>过往调查 · {past.length}</summary>
                  {past.map(row)}
                </details>
              )}
            </section>
          )
        })}
    </section>
  )
}

function Practice({ desk, refresh }: { desk: Desk; refresh: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  async function start() {
    setBusy(true)
    fail('')
    const agentId = desk.agents.find((a) => a.model === 'lead')!.id
    try {
      const { id } = await api('/tasks', {
        agentId,
        projectId: desk.projects[0].id,
        goal: '订单首屏为什么加载两次？',
        criteria: '找出调用位置，区分静态代码和实际网络请求。',
        context: '请咨询林深核对启动源码，确认验收范围后再交付。',
      })
      await api(`/tasks/${id}/runs`, {
        agentId,
        collaborate: true,
        consultantIds: [desk.agents.find((a) => a.model === 'scout')!.id],
        requestId: crypto.randomUUID(),
      })
      await refresh()
      location.hash = 'desk/' + id
    } catch (e) {
      fail(String(e))
      await refresh()
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="practice line">
      <span className="flex">隔离演练 · 北辰咨询林深核对订单源码。模拟模型按脚本响应，不计费。</span>
      <button disabled={busy} onClick={start}>
        发起模拟协作
      </button>
      {error && <div role="alert">{error}</div>}
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
