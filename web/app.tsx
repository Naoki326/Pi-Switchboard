import { createRoot } from 'react-dom/client'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { MailContext } from '../src/mail.ts'
import { PageSelection, pageContext, workContext } from './MailContext.tsx'
import { BriefcaseBusiness, Sun, MessageCircle, PanelRightClose, X, FlaskConical, Plus, Users, Blocks, Trash2 } from 'lucide-react'
import type { Desk } from '../src/model.ts'
import { ApprovalRequest } from './ApprovalRequest.tsx'
import { DeskExtensionPrompt } from './ExtensionDialog.tsx'
import './app.css'
import './folio.css'
import { ProfileEditor } from './profiles.tsx'
import { CapabilitiesPage } from './capabilities.tsx'
import { Appearance } from './appearance.tsx'
import { api, EditorDialog, Modal, type Editor } from './forms.tsx'
import { Conversations, type Chat, useMail } from './mail.tsx'
import { attentionCount, Today } from './today.tsx'
import { OpenSharedWork } from './share.tsx'
import { Workspace } from './Workspace.tsx'
import { Avatar } from './avatar.tsx'
import type { Envelope } from './guild.ts'
import { GuildHall } from './guild-hall.tsx'
import { PixelHall } from './pixel-hall.tsx'
import { WorkLibrary, type Shelf, shelfLink } from './projects.tsx'
import { deliveries, prioritized, runLabel, taskLink, time } from './work.ts'
import { queued } from '../src/progress.ts'

type Props = { desk: Desk; edit: (editor: Editor) => void }
const readRoute = () => location.hash.slice(1).split('/')
const isScoped = (view: string) => view === 'project' || view === 'events'
function workId([view, key, sub]: string[]) {
  return isScoped(view) ? Number(sub) : ['desk', 'archive', 'home'].includes(view) ? Number(key) : NaN
}
const nav = [
  ['home', '我的一天', Sun],
  ['desk', '工作', BriefcaseBusiness],
  ['agents', '团队', Users],
] as const

const compact = window.matchMedia('(max-width: 980px)')
function chatLink([, key, agent]: string[]): Chat {
  if (key === 'new' && Number(agent)) return { kind: 'person', id: Number(agent) }
  return Number(key) ? { kind: 'thread', id: Number(key) } : { kind: 'people' }
}

function mailLink(chat: Chat) {
  return chat.kind === 'people' ? '#mail' : chat.kind === 'person' ? `#mail/new/${chat.id}` : `#mail/${chat.id}`
}

type SourceLocation = { postId?: string; section?: string; label?: string; excerpt?: string }
type ChatVisit = { chat: Chat; full: boolean; target: string; source: SourceLocation }

function locateSource({ postId, section, label, excerpt }: SourceLocation) {
  const root = document.querySelector<HTMLElement>('.workspace')
  if (!root || (!section && !postId)) return
  const find = () => {
    if (postId) return root.querySelector<HTMLElement>(`.blackboard .post[data-post-id="${CSS.escape(postId)}"]`)
    const nodes = root.querySelectorAll<HTMLElement>('[data-context-section], .reading .art-site, .delivery-code, [data-source-line], .art-excerpts button')
    const visible = Array.from(nodes).filter(node => node.getClientRects().length)
    return visible.findLast(node => excerpt && node.textContent?.includes(excerpt)) ??
      visible.find(node => label && node.dataset.contextLabel === label) ??
      visible.find(node => node.dataset.contextSection === section) ??
      root.querySelector<HTMLElement>(section === 'code' ? '.delivery-code' : '.reading .art-site')
  }
  function reveal(node: HTMLElement) {
    node.scrollIntoView({ block: 'center' })
    node.animate([{ backgroundColor: 'var(--amber-bg)' }, { backgroundColor: 'transparent' }], 2400)
  }
  const immediate = find()
  if (immediate) return reveal(immediate)
  const observer = new MutationObserver(() => {
    const node = find()
    if (node) { observer.disconnect(); reveal(node) }
  })
  observer.observe(root, { childList: true, subtree: true })
  const stop = window.setTimeout(() => observer.disconnect(), 5000)
  return () => { observer.disconnect(); window.clearTimeout(stop) }
}

function App() {
  const [desk, update] = useState<Desk>()
  const [route, navigate] = useState(readRoute)
  const [view, key, sub, detail] = route
  const [listOrigin, setOrigin] = useState<string>()
  const [initialQuery, search] = useState<string>()
  const reading = useRef(new Map<number, string>())
  const [editor, edit] = useState<Editor>()
  const [error, fail] = useState('')
  const mail = useMail()
  const [chat, select] = useState<Chat>(() => (view === 'mail' ? chatLink(readRoute()) : { kind: 'people' }))
  const [narrow, resize] = useState(compact.matches)
  const mailbox = view === 'mail'
  const [context, attach] = useState<MailContext>()
  const [visit, setVisit] = useState<ChatVisit>()
  const [workFolded, foldWork] = useState(true)
  const [settingsFolded, foldSettings] = useState(true)
  const [boardFolded, foldBoard] = useState(true)
  const scoped = isScoped(view)
  const id = workId(route)
  const projectView = scoped || view === 'desk' || view === 'archive'
  const isWork = !!id
  const [folded, fold] = view === 'capabilities' ? [settingsFolded, foldSettings]
    : isWork ? [boardFolded, foldBoard] : [workFolded, foldWork]
  const [overlay, cover] = useState(false)
  const shown = mailbox || (narrow ? overlay : !folded)
  const modalChat = narrow && shown && (!mailbox || chat.kind !== 'people')
  const panel = useRef<HTMLElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  function chooseChat(next: Chat) {
    if (next.kind === 'thread' && mail.letters?.find(m => m.id === next.id)?.taskId !== null) attach(undefined)
    else if (current && (next.kind === 'person' || chat.kind === 'people') && !context) attach(workContext(current))
    select(next)
    if (mailbox && readRoute()[0] === 'mail') history.replaceState(history.state, '', mailLink(next))
  }
  function showChat(next: Chat, reference: MailContext | undefined) {
    if (next.kind === 'thread' && !mail.letters?.some((m) => m.id === next.id)) mail.reload()
    select(next)
    attach(reference)
    fold(false)
    cover(compact.matches)
  }
  function openChat(next: Chat) {
    showChat(next, next.kind === 'thread' ? undefined : pageContext(current))
  }
  function openSelection(reference: MailContext) {
    const direct = chat.kind === 'person' || (chat.kind === 'thread' && mail.letters?.some(m => m.id === chat.id && m.taskId === null && m.answer))
    showChat(direct ? chat : { kind: 'people' }, reference)
  }
  function hideChat() {
    if (mailbox) location.hash = 'home'
    fold(true)
    cover(false)
    toggle.current?.focus({ preventScroll: true })
  }
  useEffect(() => {
    const change = () => {
      resize(compact.matches)
      cover(false)
    }
    compact.addEventListener('change', change)
    // 首次渲染到订阅之间可能已经从桌面变为窄屏，不能留下挡住角色的对话栏。
    resize(compact.matches)
    return () => compact.removeEventListener('change', change)
  }, [])
  useEffect(() => {
    if (modalChat && !panel.current?.contains(document.activeElement)) panel.current?.focus({ preventScroll: true })
  }, [modalChat, !!desk])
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
    const change = (event: HashChangeEvent) => {
      const route = readRoute()
      const previous = new URL(event.oldURL).hash
      const task = workId(route)
      if (route[0] !== 'desk' || task) search(undefined)
      if (!task) setOrigin(undefined)
      else if (!workId(previous.slice(1).split('/'))) {
        const fromList = /^#(?:home|desk|archive|events(?:\/[^/]+)?)$/.test(previous)
        setOrigin(fromList ? previous : undefined)
        const version = fromList && reading.current.get(task)
        const index = isScoped(route[0]) ? 3 : 2
        if (version && !route[index]) {
          route[index] = version
          history.replaceState(history.state, '', '#' + route.join('/'))
        }
      }
      cover(false)
      setVisit(active => active?.target === location.hash ? active : undefined)
      attach(undefined)
      if (route[0] === 'mail') {
        select(chatLink(route))
        mail.reload()
        foldWork(true)
      }
      window.scrollTo(0, 0)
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
  const active = view === 'capabilities' || view === 'agents' ? view : projectView || isWork ? 'desk' : 'home'
  const mode: Shelf =
    view === 'events' ? 'events' : view === 'archive' || (view === 'project' && sub === 'archive') ? 'archive' : 'work'
  const selected = scoped && !!key
  const scope = key === 'none' ? null : Number(key)
  // 工作编号全局唯一。旧项目的收藏链接和已打开的页面随工作迁移。
  const current = isWork ? tasks.find(t => t.id === id) : undefined
  const origin = current && listOrigin?.startsWith('#events/') && listOrigin !== shelfLink('events', current.projectId)
    ? shelfLink(current.archivedAt ? 'archive' : 'work', current.projectId)
    : listOrigin
  const version = scoped ? detail : sub
  const inquiry = current && view === 'desk' && route[3] === 'inquiry' ? mail.letters?.find(m =>
    m.id === Number(route[4]) && m.taskId === current.id && m.runId === version && m.anchor?.runId === version) : undefined
  useEffect(() => {
    if (origin && current && version && current.runs.some(run => run.id === version)) {
      reading.current.set(current.id, version)
    }
  }, [origin, current?.id, version])
  const projectId = current ? current.projectId : selected ? scope : undefined
  const project = desk?.projects.find((p) => p.id === projectId)
  const projectTasks = tasks.filter((t) => t.projectId === projectId)
  const list = prioritized(projectTasks.filter((t) => !t.archivedAt))
  const index = projectView && !isWork
  function visitFromChat(target: string, source: SourceLocation) {
    setVisit({ chat, full: mailbox, target, source })
    cover(false)
    if (target.startsWith('#desk/')) foldBoard(false)
    else foldWork(true)
    location.hash = target
  }
  function openSharedWork(taskId: number, created: boolean, postId?: number) {
    const target = !created && taskId === current?.id ? location.hash : '#desk/' + taskId
    visitFromChat(target, { postId: postId?.toString() })
  }
  const returning = visit && location.hash === visit.target ? visit : undefined
  function returnToChat() {
    if (!returning) return
    setVisit(undefined)
    if (returning.full) location.hash = mailLink(returning.chat)
    else showChat(returning.chat, undefined)
  }
  useLayoutEffect(() => {
    if (!returning || !current || current.id !== workId(readRoute())) return
    return locateSource(returning.source)
  }, [returning, current?.id, view, version])
  useEffect(() => {
    function move(e: KeyboardEvent) {
      if (
        modalChat ||
        e.isComposing ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        document.querySelector('dialog[open], :popover-open') ||
        (e.target as HTMLElement).closest('input,select,textarea,button,[contenteditable]')
      )
        return
      if (e.key === 'Escape' && current && origin && !shown) {
        location.hash = origin
        return
      }
      if (e.key === '/') {
        e.preventDefault()
        if (!index || mode === 'events')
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
  }, [current, list, index, modalChat, mode, origin, shown, projectId])
  if (!desk)
    return (
      <main className="loading" role="status">
        {error || '正在读取工作区…'}
      </main>
    )
  const practice = desk.practice === 'active'
  const prompt = desk.extensionPrompts?.[0]
  const newTask = () => edit({ kind: 'task' })
  const next = list.find((r) => r.task !== current && r.rank < 4)
  const count = attentionCount(tasks)
  const carbon = active === 'home' || index
  const readingId = context?.taskId === current?.id ? context?.runId : undefined
  const editions = current && readingId ? deliveries(current) : []
  const edition = editions.findIndex(r => r.id === readingId)
  const back = origin ?? shelfLink(view === 'events' ? 'events' : current?.archivedAt ? 'archive' : 'work', current?.projectId ?? null)
  return (
    <>
      <header className="mast" data-carbon={carbon} inert={modalChat}>
        <div className="wrap">
          <a aria-label="Switchboard" className="brand" href="#home">
            {carbon ? <b className="folio-mark" aria-hidden="true">S</b> : <img className="brand-mark" src="./favicon.svg" alt="" />}
            <span>Switchboard</span>
          </a>
          <nav className="dock" aria-label="个人工作栏">
            {nav.map(([path, name, Icon]) => (
              <a
                key={path}
                href={'#' + path}
                onClick={(event) => {
                  if (location.hash === event.currentTarget.hash) window.scrollTo(0, 0)
                }}
                aria-current={!mailbox && path === active ? 'page' : undefined}
              >
                <Icon />
                {name}
                {path === 'home' && count > 0 && <b title={count + ' 项请求需要关注'}>{count}</b>}
              </a>
            ))}
            <button ref={toggle} aria-expanded={shown} aria-current={mailbox ? 'page' : undefined} onClick={() => {
              if (shown) return hideChat()
              const reference = pageContext(current)
              if (reference) openSelection(reference)
              else location.hash = mailLink(chat)
            }}>
              <MessageCircle />
              对话
            </button>
            <a href="#capabilities" aria-current={active === 'capabilities' ? 'page' : undefined}>
              <Blocks />能力
            </a>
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
      <PageSelection task={current} onChat={openSelection} onInquiry={id => openChat({ kind: 'thread', id })} />
      <div className="wrap office" data-carbon={carbon} data-side={shown} data-task={!!current} data-mailbox={mailbox}>
        <main hidden={mailbox} inert={modalChat}>
          {returning && active === 'agents' && <button className="quiet chat-return" aria-label="回到原话题" onClick={returnToChat}>← 回到原话题</button>}
          {error && <div role="alert">{error}</div>}
          {desk.approvals?.map(item => shown && chat.kind === 'thread' && item.mailId === chat.id
            ? null : <ApprovalRequest key={item.id} item={item} refresh={refresh} />)}
          {practice ? <Practice desk={desk} refresh={refresh} /> : desk.lab && <p className="notice">隔离环境 · 模拟模型</p>}
          {mailbox ? null : active === 'home' ? (
            <Today desk={desk} refresh={refresh} letters={mail.letters ?? []} openChat={openChat} create={newTask}
              findWork={query => { search(query); location.hash = 'desk' }} />
          ) : active === 'capabilities' ? (
            practice ? <p className="notice">演练不读取或修改正式能力配置。</p> : <CapabilitiesPage desk={desk} tab={key} focus={sub} />
          ) : active === 'agents' ? (
            <Team desk={desk} refresh={refresh} edit={edit} route={key} openChat={openChat}
              letters={mail.offline ? [] : mail.letters?.filter(m => m.taskId === null && m.status === 'running')
                .map(({ id, agentId, taskId, status }) => ({ id, agentId, taskId, status }))} />
          ) : index && (!selected || project || scope === null) ? (
            <WorkLibrary
              key={shelfLink(mode, projectId)}
              desk={desk}
              scope={projectId}
              initialQuery={initialQuery}
              register={() => edit({ kind: 'project' })}
              mode={mode}
              refresh={refresh}
              openChat={openChat}
            />
          ) : current ? (
            <Workspace
              narrow={narrow}
              scoped={scoped}
              letters={shown ? [] : mail.letters ?? []}
              onNavigate={() => foldBoard(true)}
              returnToChat={returning ? returnToChat : undefined}
              postTarget={returning?.source}
              desk={desk}
              task={current}
              runId={version}
              returnTo={inquiry?.anchor && { id: inquiry.id, anchor: inquiry.anchor, route }}
              rememberReading={runId => reading.current.set(current.id, runId)}
              refresh={refresh}
              edit={edit}
              back={back}
              openChat={openChat}
              next={next}
            />
          ) : (
            <section className="welcome panel">
              <h1>{index ? '找不到这个项目' : '找不到这项工作'}</h1>
              <a href={view === 'events' ? '#events' : '#desk'}>返回工作入口</a>
            </section>
          )}
        </main>
        <aside
          ref={panel}
          tabIndex={-1}
          className="companion"
          data-carbon="true"
          data-directory={mailbox && chat.kind === 'people'}
          aria-label="同事与对话"
          hidden={!shown}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !document.querySelector('dialog[open]')) hideChat()
          }}
          onClick={(e) => {
            const link = (e.target as Element).closest<HTMLAnchorElement>('a[href^="#"]')
            if (!link || e.defaultPrevented || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
            if (/^#(desk|agents)\//.test(link.hash)) {
              e.preventDefault()
              // 同一引用不会触发 hashchange，仍按一次新的导航处理。
              if (inquiry && link.hash === location.hash) navigate(readRoute())
              const { postId, contextSection, contextLabel, contextExcerpt } = link.dataset
              visitFromChat(link.hash, { postId, section: contextSection, label: contextLabel, excerpt: contextExcerpt })
            } else cover(false)
          }}
        >
          <header>
            {current && narrow ? <button className="quiet mail-to-work" onClick={hideChat}>
              ← 返回工作 #{current.id}{edition >= 0 && `（第 ${editions.length - edition} 版）`}
            </button> : <h2><MessageCircle /> {mailbox ? '对话与信箱' : '对话'}</h2>}
            <button className="quiet" aria-label="收起对话" onClick={hideChat}>
              {narrow ? <X /> : <PanelRightClose />}
            </button>
          </header>
          <OpenSharedWork.Provider value={openSharedWork}>
            <Conversations desk={desk} refresh={refresh} mail={mail} chat={chat} select={chooseChat} visible={shown} close={hideChat}
              full={mailbox && !narrow} context={context} currentTaskId={current?.id} />
          </OpenSharedWork.Provider>
        </aside>
      </div>
      {prompt && <DeskExtensionPrompt key={prompt.id} prompt={prompt} refresh={refresh}/>}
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

function DeleteAgent({ agent, close, refresh }: {
  agent: Desk['agents'][number]; close: () => void; refresh: () => Promise<void>
}) {
  const [busy, saving] = useState(false)
  const [error, fail] = useState('')
  async function remove() {
    saving(true)
    try {
      await api(`/agents/${agent.id}/delete`, {})
      await refresh()
      if (location.hash === '#agents/' + agent.id) location.hash = 'agents'
      close()
    } catch (e) {
      fail(String(e))
      saving(false)
    }
  }
  return <Modal title="删除 Agent" close={busy ? () => {} : close}>
    <div className="sb-editor">
      <p>确定删除「{agent.name}」？删除后，该成员将从团队中移除，不能再接收委派或新消息。</p>
      <small>历史工作、执行记录、对话和署名都会保留。已启动的执行不会被停止。该成员负责的工作需手动接回或转交，引用该成员的工作流需重新选择成员。</small>
      {error && <div role="alert">{error}</div>}
      <footer className="sb-actions">
        <button data-initial-focus disabled={busy} onClick={close}>取消</button>
        <button className="danger" disabled={busy} onClick={() => void remove()}>确认删除</button>
      </footer>
    </div>
  </Modal>
}

function Team({ desk, edit, route, openChat, refresh, letters }: Props & {
  route?: string
  openChat: (chat: Chat) => void
  refresh: () => Promise<void>
  letters?: Envelope[]
}) {
  const id = Number(route)
  const hall = route !== 'manage' && !id
  const [profile, configure] = useState<number>()
  const [deleting, confirmDelete] = useState<Desk['agents'][number]>()
  const member = desk.agents.find(a => a.id === profile)
  return (
    <section className="team">
      {deleting && <DeleteAgent agent={deleting} close={() => confirmDelete(undefined)} refresh={refresh}/>}
      {member && <ProfileEditor agent={member} refresh={refresh} close={() => configure(undefined)}/>}
      <div className="line page-head">
        <h1 className="flex">{hall ? '团队' : '成员管理'}</h1>
        {hall ? <a href="#agents/manage">成员管理</a> : <a href="#agents">公会大厅</a>}
        {desk.practice !== 'active' && (
          <button onClick={() => edit({ kind: 'agent' })}>
            <Plus />
            添加成员
          </button>
        )}
      </div>
      {!desk.agents.length && <p>添加成员后，点「能力与预设」调整个人能力，或为同一位成员创建多套工作预设。</p>}
      {hall ? <GuildHall desk={desk} letters={letters} Scene={PixelHall} openChat={openChat}/> : desk.agents
        .toSorted((a, b) => Number(b.id === id) - Number(a.id === id))
        .map((a) => {
          const jobs = desk.tasks
            .flatMap((task) => [...task.runs, ...task.reviews].filter((r) => r.agentId === a.id).map((run) => ({ task, run })))
            .sort((a, b) => b.run.startedAt.localeCompare(a.run.startedAt))
          const ongoing = desk.tasks.filter(t => !t.archivedAt && !t.acceptedAt && !t.canceledAt)
          const involved = ongoing.filter(t => t.ownerAgentId === a.id || t.participantIds.includes(a.id))
          const planned = ongoing.filter(t => t.agentId === a.id && !t.runs.length && !involved.includes(t))
          const live = jobs.filter((j) => j.run.status === 'running')
          const inQueue = live.filter(j => queued(j.run)).length
          const working = live.length - inQueue
          const past = jobs.filter((j) => j.run.status !== 'running')
          const row = ({ task, run }: (typeof jobs)[number]) => (
            <a className="line" key={run.id} href={taskLink(task, run.parentRunId ?? run.id)}>
              {task.goal}
              <small>
                {run.assignment ? '分工 · ' : run.parentRunId && '复核 · '}
                {runLabel(task, run)} ·{' '}
                {time(run.startedAt)}
              </small>
            </a>
          )
          return (
            <section key={a.id} className="panel person">
              <div className="line">
                <Avatar id={a.id} size={46} />
                <h2>{a.name}</h2>
                <small>{[working && `${working} 项调查中`, inQueue && `${inQueue} 项排队中`].filter(Boolean).join(' · ') || '没有进行中的调查'}</small>
                <button className="end" onClick={() => openChat({ kind: 'person', id: a.id })}>
                  <MessageCircle />
                  单独聊聊
                </button>
                {desk.practice !== 'active' && <>
                  <button onClick={() => edit({ kind: 'agent', agent: a })}>编辑 Agent</button>
                  <button className="profile-entry" onClick={() => configure(a.id)}><Blocks/>能力与预设</button>
                  <button className="danger" onClick={() => confirmDelete(a)}><Trash2/>删除 Agent</button>
                </>}
              </div>
              <p>{a.role}</p>
              <small>
                {a.provider} / {a.model}
                {!!a.presets?.length && <> · {a.presets.length} 套预设 · 默认：{a.presets.find(p => p.id === a.defaultPresetId)?.name ?? '成员基础'}</>}
              </small>
              {involved.map(t => <a className="line" key={t.id} href={taskLink(t)}>
                {t.goal}
                <small>{[t.ownerAgentId === a.id && '负责推进', t.participantIds.includes(a.id) && '持续参与'].filter(Boolean).join(' · ')}</small>
              </a>)}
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
  async function start(independent: boolean) {
    setBusy(true)
    fail('')
    const agentId = desk.agents.find((a) => a.model === 'lead')!.id
    try {
      if (independent) {
        const { id } = await api('/tasks', {
          goal: '调研适合本地部署的多 Agent 协作框架',
          context: '团队想在内网试点。请比较 LangGraph 和 AutoGen，区分本地运行与完全离线。',
          criteria: '列出候选方案、运行依赖和试点建议，标明仍需验证的内容。',
        })
        await refresh()
        location.hash = 'desk/' + id
        return
      }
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
      <span className="flex">隔离演练 · 模拟模型按脚本响应，不计费。转交给北辰后可自动分工。交接时写「必须完全离线」可直接看交付，否则等你决定。</span>
      <button disabled={busy} onClick={() => start(true)}>新建独立调研</button>
      <button disabled={busy} onClick={() => start(false)}>
        发起模拟协作
      </button>
      {error && <div role="alert">{error}</div>}
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
