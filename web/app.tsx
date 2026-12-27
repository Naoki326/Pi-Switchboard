import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Archive, ArchiveRestore, ArrowUpRight, Bot, CheckCheck, ChevronRight, Folder, FolderPlus, Inbox, Layers3, PanelLeft, Pencil, Plus, Radio, UsersRound } from 'lucide-react'
import type { Agent, Desk, Project, Task } from '../src/model.ts'
import { api, EditorDialog, type Editor } from './forms.tsx'
import './app.css'
import { History } from './history.tsx'

const code = (id: number) => 'T-' + String(id).padStart(3, '0')
const route = () => location.hash.slice(1).split('/')
const go = (to: string) => { location.hash = to }
export function Avatar({ agent }: { agent: Pick<Agent, 'id' | 'name'> }) {
  return <span className={'avatar tone' + agent.id % 5}>{agent.name.slice(0, 1).toUpperCase()}</span>
}

function App() {
  const [desk, setDesk] = useState<Desk>()
  const [[view, key, selected], navigate] = useState(route)
  const [editor, edit] = useState<Editor>()
  const [offline, setOffline] = useState(false)
  const [error, setError] = useState('')
  const [collapsed, fold] = useState(false)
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
  const project = view === 'project' ? projects.find(p => p.id === Number(key)) : undefined
  const team = view === 'agents'
  const archived = view === 'archive'
  const list = tasks.filter(t => !!t.archivedAt === archived && (!project || t.projectId === project.id))
  const current = list.find(t => t.id === Number(project ? selected : key)) ?? list[0]
  const base = project ? `project/${project.id}` : archived ? 'archive' : 'desk'
  const newAgent = () => edit({ kind: 'agent' })
  const newProject = () => edit({ kind: 'project' })
  const newTask = () => edit({ kind: 'task' })
  const agent = agents.find(a => a.id === Number(key)) ?? agents[0]
  return <div className={'shell' + (collapsed ? ' folded' : '')}>
    <aside>
      <a className="brand" href="#desk"><span><Layers3/></span>Pi Switchboard</a>
      <button className="primary create" onClick={newTask}><Plus/>新建任务</button>
      <nav>
        <a className={!team && base === 'desk' ? 'on' : ''} href="#desk"><Inbox/>工作台 <small>{tasks.filter(t => !t.archivedAt && !t.acceptedAt).length}</small></a>
        <a className={team ? 'on' : ''} href="#agents"><UsersRound/>Agent 团队<small>{agents.length}</small></a>
        <a className={archived ? 'on' : ''} href="#archive"><Archive/>归档</a>
      </nav>
      <div className="cap">本地项目<button onClick={newProject} title="添加项目" aria-label="登记项目"><Plus/></button></div>
      {projects.map(p => <a href={'#project/' + p.id} title={p.path} className={p === project ? 'on' : ''} key={p.id}>
        <Folder/><span className="cut">{p.name}</span><small>{tasks.filter(t => t.projectId === p.id && !t.archivedAt && !t.acceptedAt).length}</small>
      </a>)}
      {!projects.length && <button onClick={newProject}><FolderPlus/>添加本地目录</button>}
      <div className="cap">协作者<button onClick={newAgent} title="新建 Agent" aria-label="新建 Agent"><Plus/></button></div>
      {agents.map(a => <a key={a.id} href={'#agents/' + a.id}><Avatar agent={a}/><span className="cut">{a.name}</span></a>)}
      {!agents.length && <button onClick={newAgent}><Bot/>配置 Agent</button>}
      <div className="connection"><Radio/>{offline ? '连接中断' : '本地服务已连接'}</div>
    </aside>
    <main>
      <header className="toolbar"><button aria-label="切换侧栏" onClick={() => fold(!collapsed)}><PanelLeft/></button>
        <strong>{team ? 'Agent 团队' : archived ? '归档' : '工作台'}</strong>
        {project && <><ChevronRight/><span className="cut" title={project.path}>{project.name}</span></>}
        {(collapsed || team) && <button className="end" onClick={team ? newAgent : newTask}><Plus/>{team ? '添加成员' : '新建工作'}</button>}
      </header>
      {offline && <div role="alert">与本地服务失去连接，正在重连。当前显示上一次同步的内容。</div>}
      {error && <div role="alert">{error}</div>}
      {team ? <Team desk={desk} agent={agent} edit={edit}/> : !list.length ?
        <div className="empty"><Inbox/><h2>{archived ? '还没有归档任务' : project ? '在这个项目中开始工作' : '第一项工作，准备交给谁？'}</h2>
          {!archived && <><p>{project?.path || '选择本地项目，记录调查目标和验收要求。建档不会启动模型。'}</p>
            <button className="primary" onClick={projects.length ? newTask : newProject}><Plus/>{projects.length ? '创建第一项任务' : '添加第一个项目'}</button></>}
        </div> : <div className="split">
          <section className="queue">{list.map(t => <a key={t.id} href={'#' + base + '/' + t.id} className={t === current ? 'chosen' : ''}>
            <strong>{t.goal}</strong><small>{code(t.id)} · {projects.find(p => p.id === t.projectId)?.name} · {t.priority}优先级</small>
          </a>)}</section>
          <article key={current.id}>
            <div className="line crumbs"><Folder/>{projects.find(p => p.id === current.projectId)?.name ?? '未绑定项目'}<ChevronRight/>{code(current.id)}
              <button className="end" onClick={async () => {
                try {
                  await api(`/tasks/${current.id}/archive`, { archived: !archived }); await refresh()
                  go((archived ? 'desk/' : 'archive/') + current.id)
                } catch (e) { setError(String(e)) }
              }}>{archived ? <ArchiveRestore/> : <Archive/>}{archived ? '移出归档' : '归档任务'}</button>
            </div>
            <h1>{current.goal}</h1>
            <div className="line meta">负责人 <strong>{current.owner}</strong><span>优先级　{current.priority}</span>
              {current.acceptedAt && <span><CheckCheck/>已验收</span>}</div>
            <Brief task={current} project={projects.find(p => p.id === current.projectId)}/>
            <History task={current} projects={projects} agents={agents} newAgent={newAgent} refresh={refresh}/>
          </article>
        </div>}
    </main>
    {editor && <EditorDialog editor={editor} desk={desk} project={project} close={() => edit(undefined)}
      saved={async to => { await refresh(); edit(undefined); go(to) }}/>}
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
  if (!agent) return <div className="empty"><UsersRound/><h2>组建你的调查团队</h2><p>为每位 Agent 指定职责和 Pi 模型。不同任务可以同时委派。</p>
    <button className="primary" onClick={() => edit({ kind: 'agent' })}>创建第一位 Agent</button></div>
  return <div className="split">
    <section className="queue">{desk.agents.map(a => <a key={a.id} href={'#agents/' + a.id} className={a === agent ? 'chosen' : ''}>
      <div className="line"><Avatar agent={a}/><strong>{a.name}</strong></div><small>{a.provider} / {a.model}</small></a>)}</section>
    <article><div className="line profile"><Avatar agent={agent}/><h1>{agent.name}</h1>
      <button className="end outline" onClick={() => edit({ kind: 'agent', agent })}><Pencil/>编辑 Agent</button></div>
      <dl><dt>职责</dt><dd>{agent.role}</dd><dt>执行模型</dt><dd className="mono">{agent.provider} / {agent.model}</dd>
        <dt>工作能力</dt><dd>项目内只读　·　列目录、读取文件、搜索文本</dd></dl>
      <h2>计划委派</h2>
      {desk.tasks.filter(t => t.agentId === agent.id && !t.runs.length).map(t => <a className="line related" key={t.id} href={'#' + (t.archivedAt ? 'archive' : 'desk') + '/' + t.id}>{t.goal}<ArrowUpRight/></a>)}
    </article>
  </div>
}

createRoot(document.getElementById('root')!).render(<App />)
