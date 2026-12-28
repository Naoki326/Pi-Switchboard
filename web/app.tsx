import { createRoot } from 'react-dom/client'
import { useEffect, useRef, useState } from 'react'
import { Activity, Sun, MessageCircle, PanelRightClose, X, FlaskConical, Layers, Plus, Users } from 'lucide-react'
import type { Desk } from '../src/model.ts'
import './app.css'
import { Appearance } from './appearance.tsx'
import { api, EditorDialog, type Editor } from './forms.tsx'
import { Conversations, type Chat, useMail } from './mail.tsx'
import { attentionCount, Today } from './today.tsx'
import { OpenSharedWork } from './share.tsx'
import { Board } from './board.tsx'
import { Avatar } from './avatar.tsx'
import { ChooseProject, ProjectShelf, type Shelf, type Filter, shelfLink } from './projects.tsx'
import { prioritized, statuses, taskLink, time } from './work.ts'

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
  const [filters, filter] = useState<Record<string, Filter>>({})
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
  const scoped = view === 'project' || view === 'events'
  const id = Number(scoped ? sub : key)
  const isWork = !!id && ['home', 'desk', 'project', 'archive', 'events'].includes(view)
  const active =
    view === 'agents' || view === 'events'
      ? view
      : view === 'desk' || view === 'project' || view === 'archive' || isWork
        ? 'desk'
        : 'home'
  const mode: Shelf =
    view === 'events' ? 'events' : view === 'archive' || (view === 'project' && sub === 'archive') ? 'archive' : 'work'
  const selected = scoped && !!key
  const scope = key === 'none' ? null : Number(key)
  const current = isWork ? tasks.find((t) => t.id === id && (!selected || t.projectId === scope)) : undefined
  const projectId = current ? current.projectId : selected ? scope : undefined
  const project = desk?.projects.find((p) => p.id === projectId)
  const projectTasks = tasks.filter((t) => t.projectId === projectId)
  const list = prioritized(projectTasks.filter((t) => !t.archivedAt))
  const index = !isWork && (active === 'desk' || active === 'events')
  const filterKey = mode + ':' + key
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
        e.isComposing ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        document.querySelector('dialog[open], :popover-open') ||
        (e.target as HTMLElement).closest('input,select,textarea,button,[contenteditable]')
      )
        return
      if (e.key === '/') {
        e.preventDefault()
        if (!index || !selected || mode !== 'work')
          location.hash = projectId === undefined ? 'desk' : shelfLink('work', projectId)
        else document.querySelector<HTMLInputElement>('.filters input')?.focus()
        return
      }
      if (!current || !['j', 'k'].includes(e.key)) return
      const next = list[list.findIndex((r) => r.task === current) + (e.key === 'j' ? 1 : -1)]
      if (next) location.hash = taskLink(next.task)
    }
    window.addEventListener('keydown', move)
    return () => window.removeEventListener('keydown', move)
  }, [current, list, index, narrow, overlay, mode, selected, projectId])
  if (!desk)
    return (
      <main className="loading" role="status">
        {error || '正在读取工作区…'}
      </main>
    )
  const practice = desk.practice === 'active'
  const newTask = () => edit({ kind: 'task' })
  const next = list.find((r) => r.task !== current && r.rank < 4)
  const count = attentionCount(tasks)
  const back = shelfLink(view === 'events' ? 'events' : current?.archivedAt ? 'archive' : 'work', current?.projectId ?? null)
  return (
    <>
      <header className="mast" inert={narrow && overlay}>
        <div className="wrap">
          <a aria-label="Switchboard" className="brand" href="#home">
            <svg className="brand-mark" viewBox="0 0 40 40" aria-hidden="true">
              <rect x="1" y="1" width="38" height="38" rx="13" fill="#6351e8" />
              <path fill="#fff" d="M8 18a12 11 0 1 1 7 10l-7 3 2-7q-2-3-2-6" />
              <path d="M16 17v1m8-1v1m-7 4q3 3 6 0" fill="none" stroke="#5140c4" strokeWidth="2.3" strokeLinecap="round" />
              <circle cx="32" cy="8" r="5" fill="#ffcb5b" stroke="white" strokeWidth="1.5" />
            </svg>
            <span>Switchboard</span>
          </a>
          <nav className="dock" aria-label="个人工作栏" inert={narrow && overlay}>
            {nav.map(([path, name, Icon]) => (
              <a
                key={path}
                href={'#' + path}
                onClick={(event) => {
                  if (location.hash === event.currentTarget.hash) window.scrollTo(0, 0)
                }}
                aria-current={path === active ? 'page' : undefined}
              >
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
          <div className="tools">
            <Appearance />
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
          ) : index && !selected ? (
            <ChooseProject desk={desk} mode={mode} register={() => edit({ kind: 'project' })} />
          ) : index && (project || scope === null) ? (
            <ProjectShelf
              key={filterKey}
              project={project ?? null}
              mode={mode}
              tasks={projectTasks}
              search={filters[filterKey] ?? { query: '', phase: '' }}
              filter={(v) => filter((prev) => ({ ...prev, [filterKey]: v }))}
              openChat={openChat}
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
              <h1>{index ? '找不到这个项目' : '找不到这项工作'}</h1>
              <a href={view === 'events' ? '#events' : '#desk'}>重新选择项目</a>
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
            <h2>
              <MessageCircle /> 对话
            </h2>
            <button className="quiet" aria-label="收起对话" onClick={hideChat}>
              {narrow ? <X /> : <PanelRightClose />}
            </button>
          </header>
          <OpenSharedWork.Provider value={openSharedWork}>
            <Conversations desk={desk} refresh={refresh} mail={mail} chat={chat} select={select} />
          </OpenSharedWork.Provider>
        </aside>
      </div>
      {editor && (
        <EditorDialog
          editor={editor}
          desk={desk}
          project={project}
          refresh={refresh}
          close={() => edit(undefined)}
          saved={(route) => {
            edit(undefined)
            location.hash = editor.kind === 'project' && view === 'events' ? route.replace('project/', 'events/') : route
          }}
        />
      )}
    </>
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
                <Avatar id={a.id} size={46} />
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
