import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUp, ChevronRight, Folder, FolderOpen, FolderPlus, LockKeyhole, X } from 'lucide-react'
import type { Agent, Desk, Model, Project } from '../src/model.ts'

export async function api(path: string, body?: object) {
  const response = await fetch('./api' + path, body && {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!response.ok) throw Error(await response.text())
  return response.json()
}

export function Modal({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { ref.current?.showModal() }, [])
  return <dialog ref={ref} onCancel={close} aria-label={title}>
    <header><h2>{title}</h2><button aria-label="关闭" onClick={close}><X/></button></header>
    {children}
  </dialog>
}

export type Editor = { kind: 'project' } | { kind: 'agent'; agent?: Agent } | { kind: 'task' }

type Props = {
  editor: Editor
  desk: Desk
  project?: Project
  close: () => void
  saved: (route: string) => void
}

export function EditorDialog({ editor, desk, project, close, saved }: Props) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [folder, setFolder] = useState('')
  const [picking, pick] = useState(editor.kind === 'project' || !desk.projects.length)
  const [chosen, choose] = useState<number | undefined>(project?.id ?? (desk.projects.length === 1 ? desk.projects[0].id : undefined))
  const agent = editor.kind === 'agent' && editor.agent || undefined
  const title = { project: '添加本地项目', agent: agent ? '编辑 Agent' : '新建 Agent', task: '新建任务' }[editor.kind]
  async function save(form: FormData) {
    setBusy(true)
    setError('')
    try {
      const data = Object.fromEntries(form)
      if (editor.kind === 'agent') {
        if (!data.choice) throw Error('请先配置并选择 Pi 模型')
        const { id } = await api('/agents' + (agent ? '/' + agent.id : ''), {
          name: data.name, role: data.role, ...JSON.parse(String(data.choice)),
        })
        saved('agents/' + id)
      } else {
        const projectId = picking ? (await api('/projects', { path: folder })).id : chosen
        if (editor.kind === 'project') return saved('project/' + projectId)
        const { id } = await api('/tasks', { ...data, projectId, agentId: Number(data.agentId) || null })
        saved('desk/' + id)
      }
    } catch (e) { setError(String(e instanceof Error ? e.message : e)) }
    finally { setBusy(false) }
  }
  return <Modal title={title} close={close}>
    <form onSubmit={e => { e.preventDefault(); void save(new FormData(e.currentTarget)) }}>
      {editor.kind === 'agent' ? <AgentForm agent={agent}/> : <>
        {editor.kind === 'task' && <label>工作目标<input name="goal" required autoFocus placeholder="要查清什么问题？"/></label>}
        {editor.kind === 'task' && <div className="line">
          <label className="flex">项目<select aria-label="项目" value={picking ? 'new' : chosen ?? ''} onChange={e => {
            pick(e.target.value === 'new'); choose(Number(e.target.value) || undefined)
          }}>
            <option disabled value="">选择本地目录</option>
            {desk.projects.map(p => <option key={p.id} value={p.id}>{p.name} · {p.path}</option>)}
            <option value="new">＋ 添加本地项目</option>
          </select></label>
          <label>优先级<select aria-label="优先级" name="priority" defaultValue="普通"><option>高</option><option>普通</option><option>低</option></select></label>
        </div>}
        {picking && <Folders value={folder} set={setFolder}/>}
        {editor.kind === 'task' && <>
          <label>背景<textarea name="context" placeholder="相关现象、已知线索或调查范围"/></label>
          <label>验收要求<textarea name="criteria" placeholder="需要哪些依据？怎样判断调查完成？"/></label>
          <label>计划执行者<select aria-label="计划执行者" name="agentId"><option value="">稍后选择</option>
            {desk.agents.map(a => <option key={a.id} value={a.id}>{a.name} · {a.model} · {a.role}</option>)}
          </select></label>
        </>}
      </>}
      {error && <div role="alert">{error}</div>}
      <footer>{editor.kind === 'task' && <small>负责人是你。建档不调用模型。</small>}
        <button type="button" onClick={close}>取消</button>
        <button className="primary" disabled={busy || (editor.kind === 'task' && !picking && !chosen)}>
          {busy ? '保存中…' : editor.kind === 'task' ? '创建任务' : editor.kind === 'agent' ? '保存 Agent' : '添加项目'}
        </button>
      </footer>
    </form>
  </Modal>
}

function AgentForm({ agent }: { agent?: Agent }) {
  const [models, setModels] = useState<Model[]>()
  const [error, setError] = useState('')
  const [query, search] = useState('')
  useEffect(() => { api('/models').then(setModels).catch(e => setError(e.message)) }, [])
  const matches = models?.filter(m => `${m.provider}/${m.model}`.toLowerCase().includes(query.toLowerCase()))
  return <>
    <label>名称<input autoFocus name="name" required defaultValue={agent?.name} placeholder="例如，架构调查员"/></label>
    <label>职责与工作方式<textarea name="role" required defaultValue={agent?.role} placeholder="这位 Agent 擅长什么？调查时应重点关注什么？"/></label>
    {error ? <div role="alert">{error}</div> : !models ? <small>正在读取 Pi 模型配置…</small> : !models.length ?
      <p className="notice">未发现已配置的模型。请在 Pi 中登录或配置 models.json，然后重新打开此窗口。可先创建任务。</p> : <>
        {models.length > 12 && <input aria-label="筛选模型" placeholder="按提供方或模型名筛选" value={query} onChange={e => search(e.target.value)}/>}
        <label>执行模型<select name="choice" required key={query} defaultValue={agent ? JSON.stringify({ provider: agent.provider, model: agent.model }) : ''}>
          <option disabled value="">{matches?.length ? '选择 Pi 模型' : '没有匹配的模型'}</option>
          {matches?.map(m => <option key={JSON.stringify(m)} value={JSON.stringify(m)}>{m.provider} / {m.model}</option>)}
        </select></label>
      </>}
    <div className="notice line"><LockKeyhole/>只读调查 · 列目录、读取文件、搜索文本。不执行命令。</div>
  </>
}

function Folders({ value, set }: { value: string; set: (value: string) => void }) {
  const [list, setList] = useState<{ path: string; parent: string | null; folders: string[] }>()
  const [error, setError] = useState('')
  async function open(path: string) {
    try {
      const data = await api('/folders?path=' + encodeURIComponent(path))
      setList(data); set(data.path); setError('')
    } catch (e) { setError(String(e)) }
  }
  return <div className="picker">
    <label>工作目录<input required autoFocus placeholder="粘贴本机绝对路径，或浏览目录" value={value} onChange={e => set(e.target.value)}/></label>
    <div className="line"><button type="button" onClick={() => open(value)}><FolderOpen/>浏览目录</button>
      {list?.parent && <button type="button" onClick={() => open(list.parent!)}><ArrowUp/>上一级</button>}
    </div>
    {list && <div className="folders">{list.folders.map(path => <button type="button" key={path} onClick={() => open(path)}>
      <Folder/>{path.split(/[\\/]/).pop()}<ChevronRight/></button>)}{!list.folders.length && <small>没有子目录</small>}</div>}
    {error && <div role="alert">{error}</div>}
    <small className="line"><FolderPlus/>仅添加所选目录，不复制项目。请选用可信项目。</small>
  </div>
}
