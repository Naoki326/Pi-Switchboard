import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { Archive, ArchiveRestore, ArrowLeft, ArrowUpRight, Bot, ChevronRight, Folder, FolderPlus, Inbox, Layers3, Mail, Menu, PanelLeft, Pencil, Plus, Radio, UsersRound, X } from 'lucide-react'
import type { Agent, Desk, Project, Task } from '../src/model.ts'
import { api, EditorDialog, type Editor } from './forms.tsx'
import './app.css'
import { History, states, time } from './history.tsx'
import { Studio } from './studio.tsx'
import { Mailbox } from './mail.tsx'
import { Queue, code, Status } from './queue.tsx'
import './mobile.css'

const narrow = matchMedia('(max-width: 900px)')
function watchWidth(update: () => void) {
  narrow.addEventListener('change', update)
  return () => narrow.removeEventListener('change', update)
}

const route = () => location.hash.slice(1).split('/')
const go = (to: string) => { location.hash = to }
function Avatar({ agent }: { agent: Pick<Agent, 'id' | 'name'> }) {
  return <span className={'avatar tone' + agent.id % 5}>{agent.name.slice(0, 1).toUpperCase()}</span>
}

function App() {
  const [desk, setDesk] = useState<Desk>()
  const [[view, key, selected, projectRun], navigate] = useState(route)
  const [editor, edit] = useState<Editor>()
  const [offline, setOffline] = useState(false)
  const [error, setError] = useState('')
  const [collapsed, fold] = useState(false)
  const mobile = useSyncExternalStore(watchWidth, () => narrow.matches)
  const drawer = useRef<HTMLDialogElement>(null)
  const [newlyCreated, setCreated] = useState('')
  const revision = useRef(0)
  async function refresh() {
    const current = ++revision.current
    try {
      const next = await api('/desk')
      if (revision.current === current) { setDesk(next); setOffline(false) }
    } catch { if (revision.current === current) setOffline(true) }
  }
  useEffect(() => {
    const change = () => { navigate(route()); setError('') }
    window.addEventListener('hashchange', change)
    window.addEventListener('focus', refresh)
    void refresh()
    return () => { window.removeEventListener('hashchange', change); window.removeEventListener('focus', refresh) }
  }, [])
  const running = desk?.tasks.some(t => t.runs.some(r => r.status === 'running'))
  useEffect(() => {
    const timer = setInterval(refresh, running ? 650 : 4000)
    return () => clearInterval(timer)
  }, [running])
  if (!desk) return <div className="empty">{offline ? '本地服务未连接，正在重试…' : '正在载入工作区…'}</div>
  const { projects, tasks, agents } = desk
  const practice = desk.practice === 'active'
  const project = view === 'project' ? projects.find(p => p.id === Number(key)) : undefined
  const home = !view || view === 'home'
  const team = view === 'agents'
  const mail = view === 'mail'
  const archived = view === 'archive'
  const list = tasks.filter(t => !!t.archivedAt === archived && (!project || t.projectId === project.id))
  const live = tasks.flatMap(t => t.runs.filter(r => r.status === 'running'))
  const [taskId, runId] = project ? [selected, projectRun] : [key, selected]
  const base = project ? `project/${project.id}` : archived ? 'archive' : 'desk'
  const newAgent = () => edit({ kind: 'agent' })
  const newProject = () => edit({ kind: 'project' })
  const newTask = () => edit({ kind: 'task' })
  const agent = agents.find(a => a.id === Number(key)) ?? (mobile ? undefined : agents[0])
  const detail = mobile && !home && !mail && (team ? !!agent : list.some(t => t.id === Number(taskId)))
  const sidebar = <aside>
      {mobile && <button className="dismiss" aria-label="关闭导航"><X/></button>}
      <a className="brand" href="#home"><span><Layers3/></span>Pi Switchboard</a>
      {!practice && <button className="primary create" onClick={newTask}><Plus/>新建任务</button>}
      <nav>
        <a className={home ? 'on' : ''} href="#home"><Radio/>团队现场</a>
        <a className={!home && !team && !mail && base === 'desk' ? 'on' : ''} href="#desk"><Inbox/>工作台 <small>{tasks.filter(t => !t.archivedAt && !t.acceptedAt).length}</small></a>
        <a className={mail ? 'on' : ''} href="#mail"><Mail/>信箱</a>
        <a className={team ? 'on' : ''} href="#agents"><UsersRound/>Agent 团队<small>{agents.length}</small></a>
        <a className={archived ? 'on' : ''} href="#archive"><Archive/>归档</a>
      </nav>
      <div className="cap">本地项目{!practice && <button onClick={newProject} title="添加项目" aria-label="登记项目"><Plus/></button>}</div>
      {projects.map(p => <a href={'#project/' + p.id} title={p.path} className={p === project ? 'on' : ''} key={p.id}>
        <Folder/><span className="cut">{p.name}</span><small>{tasks.filter(t => t.projectId === p.id && !t.archivedAt && !t.acceptedAt).length}</small>
      </a>)}
      {!projects.length && <button onClick={newProject}><FolderPlus/>添加本地目录</button>}
      <div className="cap">协作者{!practice && <button onClick={newAgent} title="新建 Agent" aria-label="新建 Agent"><Plus/></button>}</div>
      {agents.map(a => <a key={a.id} href={'#agents/' + a.id}><Avatar agent={a}/><span className="cut">{a.name}</span>
        {live.some(r => r.agentId === a.id) && <i className="end dot busy" title="执行中"/>}</a>)}
      {!agents.length && <button onClick={newAgent}><Bot/>配置 Agent</button>}
      <div className="connection"><Radio/>{offline ? '连接中断' : '本地服务已连接'}</div>
    </aside>
  return <div className={'shell' + (home ? ' at-home' : '') + (mobile ? ' mobile' : collapsed ? ' folded' : '')}>
    {mobile ? <dialog className="drawer" aria-label="导航" ref={drawer} onClick={e => {
      if (e.target === e.currentTarget || (e.target instanceof Element && e.target.closest('a,button'))) e.currentTarget.close()
    }}>{sidebar}</dialog> : sidebar}
    <main>
      <header className="toolbar">
        {detail ? <a className="back" aria-label={team ? '返回成员列表' : '返回任务列表'} href={'#' + (team ? 'agents' : base)}><ArrowLeft/></a> :
          mobile ? <button aria-label="打开导航" onClick={() => drawer.current?.showModal()}><Menu/></button> :
            <button aria-label="切换侧栏" onClick={() => fold(!collapsed)}><PanelLeft/></button>}
        <strong className="cut">{detail ? (team ? '成员详情' : '任务详情') :
          home ? '团队现场' : mail ? '信箱' : team ? 'Agent 团队' : archived ? '归档' : mobile && project ? project.name : '工作台'}</strong>
        {!mobile && project && <><ChevronRight/><span className="cut" title={project.path}>{project.name}</span></>}
        <div className="line end summary">
          {desk.lab && <span className="lab">{mobile ? '模拟' : '隔离测试 · 模拟模型'}</span>}
          <span className="line"><i className={'dot' + (live.length ? ' busy' : '')}/><b>{live.length}</b> 执行中</span>
        </div>
        {practice && <a className="exit-lab" href="../">退出演练</a>}
        {!practice && !detail && (mobile || collapsed || team) && <button className={mobile ? 'primary' : ''} onClick={team ? newAgent : newTask}>
          <Plus/>{team ? '添加成员' : mobile ? '新建任务' : '新建工作'}
        </button>}
      </header>
      {offline && <div role="alert">与本地服务失去连接，正在重连。当前显示上一次同步的内容。</div>}
      {error && <div role="alert">{error}</div>}
      {home ? <Studio desk={desk} refresh={refresh} selected={Number(key)} newTask={newTask} newAgent={newAgent} newProject={newProject}/> :
        mail ? <Mailbox key={key} desk={desk} initialId={Number(key) || undefined}/> : team ? <Team desk={desk} agent={agent} edit={edit}/> : !list.length ?
        <div className="empty"><Inbox/><h2>{archived ? '还没有归档任务' : project ? '在这个项目中开始工作' : '第一项工作，准备交给谁？'}</h2>
          {practice && !archived ? <a href="#home">回到团队现场发起演练</a> : !archived && <><p>{project?.path || '选择本地项目，记录调查目标和验收要求。建档不会启动模型。'}</p>
            <button className="primary" onClick={projects.length ? newTask : newProject}><Plus/>{projects.length ? '创建第一项任务' : '添加第一个项目'}</button></>}
        </div> : <Queue key={base + newlyCreated} desk={desk} list={list} base={base} selected={Number(taskId)} mobile={mobile}>
          {current => <article key={current.id}>
            <div className="line crumbs"><Folder/>{projects.find(p => p.id === current.projectId)?.name ?? '未绑定项目'}<ChevronRight/>{code(current.id)}
              <button className="end" onClick={async () => {
                try {
                  await api(`/tasks/${current.id}/archive`, { archived: !archived }); await refresh()
                  go((archived ? 'desk/' : 'archive/') + current.id)
                } catch (e) { setError(String(e)) }
              }}>{archived ? <ArchiveRestore/> : <Archive/>}{archived ? '移出归档' : '归档任务'}</button>
            </div>
            <h1>{current.goal}</h1>
            <div className="line meta"><Status task={current}/>负责人 <strong>{current.owner}</strong><span>优先级　{current.priority}</span>
              <span>创建于 {time(current.createdAt)}</span></div>
            <Brief task={current} project={projects.find(p => p.id === current.projectId)}/>
            <History key={runId} initialRun={runId} openRun={id => go(`${base}/${current.id}/${id}`)} task={current} projects={projects} agents={agents} newAgent={newAgent} refresh={refresh}/>
          </article>}
        </Queue>}
    </main>
    {editor && <EditorDialog editor={editor} desk={desk} project={project} close={() => edit(undefined)}
      saved={async to => {
        await refresh()
        if (editor.kind === 'task') setCreated(to)
        edit(undefined)
        go(to)
      }}/>}
  </div>
}

function Brief({ task, project }: { task: Task; project?: Project }) {
  return <dl>
    <dt>工作目录</dt><dd className="mono">{project?.path || '此任务尚未关联本地目录'}</dd>
    {task.context && <><dt>背景</dt><dd>{task.context}</dd></>}
    <dt>验收要求</dt><dd>{task.criteria || '未填写'}</dd>
  </dl>
}

function Team({ desk, agent, edit }: { desk: Desk; agent?: Agent; edit: (e: Editor) => void }) {
  if (!desk.agents.length) return <div className="empty"><UsersRound/><h2>组建你的调查团队</h2><p>为每位 Agent 指定职责和 Pi 模型。不同任务可以同时委派。</p>
    <button className="primary" onClick={() => edit({ kind: 'agent' })}>创建第一位 Agent</button></div>
  const work = desk.tasks.flatMap(task => task.runs.map(run => ({ task, run })))
  const roster = <section className="queue teamlist" aria-label="成员列表">{desk.agents.map(a => {
    const count = work.filter(({run}) => run.agentId === a.id && run.status === 'running').length
    return <a key={a.id} href={'#agents/' + a.id} className={a === agent ? 'chosen' : ''}>
      <div className="line"><Avatar agent={a}/><div className="flex"><strong>{a.name}</strong>
        <small className="cut">{a.provider} / {a.model}</small></div>
        <small className="end">{count ? count + ' 项执行中' : '空闲'}</small>
      </div></a>
  })}</section>
  if (!agent) return <div className="split">{roster}</div>
  const mine = work.filter(item => item.run.agentId === agent.id).sort((a,b) => b.run.startedAt.localeCompare(a.run.startedAt))
  const active = mine.filter(item => item.run.status === 'running')
  const planned = desk.tasks.filter(t => !t.archivedAt && t.agentId === agent.id && !t.runs.length)
  const past = mine.filter(item => item.run.status !== 'running')
  return <div className="split">
    {roster}
    <article key={agent.id}><div className="line profile"><Avatar agent={agent}/><h1>{agent.name}</h1>
      {desk.practice !== 'active' && <button className="end outline" onClick={() => edit({ kind: 'agent', agent })}><Pencil/>编辑 Agent</button>}</div>
      <dl><dt>职责</dt><dd>{agent.role}</dd><dt>执行模型</dt><dd className="mono">{agent.provider} / {agent.model}</dd>
        <dt>工作能力</dt><dd>项目内只读　·　列目录、读取文件、搜索文本</dd></dl>
      {[{ title: '执行中', jobs: active }, { title: '执行历史', jobs: past }].map(({title, jobs}) =>
        <section className="jobgroup" key={title}><h3>{title}<small>{jobs.length}</small></h3>
          {!jobs.length && <p>{title === '执行中' ? '当前空闲，可以委派新的调查。' : '尚无执行记录'}</p>}
          {jobs.map(({task, run}) => <a className="line related" key={run.id}
            href={'#' + (task.archivedAt ? 'archive' : 'desk') + '/' + task.id + '/' + run.id}>
            <div>{task.goal}<small>{desk.projects.find(p => p.id === task.projectId)?.name}　·　{time(run.startedAt)}　·　{run.lastActivity}</small></div>
            <span className={'end pill ' + run.status}>{states[run.status]}</span><ArrowUpRight/></a>)}
        </section>)}
      {!!planned.length && <section className="jobgroup"><h3>计划委派</h3>
        {planned.map(t => <a className="line related" key={t.id} href={'#desk/' + t.id}>{t.goal}<ArrowUpRight/></a>)}</section>}
    </article>
  </div>
}

createRoot(document.getElementById('root')!).render(<App />)
