import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUp, ChevronRight, Folder, FolderOpen, LockKeyhole, X } from 'lucide-react'
import type { Agent, Desk, Model, Project } from '../src/model.ts'
import './forms.css'

export async function api(path: string, body?: object) {
  const response = await fetch('./api' + path, body && {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!response.ok) throw Error(await response.text())
  return response.json()
}

export function Modal({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    dialog.querySelector<HTMLElement>('[data-initial-focus]')?.focus()
  }, [])
  return <dialog ref={ref} onCancel={e => { e.preventDefault(); close() }} aria-label={title}>
    <header><h2>{title}</h2><button type="button" aria-label="关闭" onClick={close}><X/></button></header>
    {children}
  </dialog>
}

export type AssignmentValue = { agentId: number | null; collaborate: boolean; consultantIds: number[]; autonomous?: boolean }

export function initialAssignment(agentId: number | null): AssignmentValue {
  return { agentId, collaborate: false, consultantIds: [] }
}

const modelName = ({ provider, model }: Model) => `${provider} / ${model}`

export function Assignment({ agents, value, onChange, lab, project, advancing }: {
  project: boolean
  advancing?: number[]
  agents: Agent[]
  value: AssignmentValue
  onChange: (v: AssignmentValue) => void
  lab: boolean
}) {
  const { agentId, collaborate, consultantIds } = value
  const executor = agents.find(a => a.id === agentId)
  return <div className="sb-assignment">
    {!advancing && <label>执行者<select aria-label="执行者" value={agentId ?? ''} disabled={!agents.length}
      onChange={e => onChange(initialAssignment(Number(e.target.value) || null))}>
      <option value="">{agents.length ? '稍后选择' : '暂无成员，可先记录工作'}</option>
      {agents.map(a => <option key={a.id} value={a.id}>{a.name} · {modelName(a)}</option>)}
    </select></label>}
    {executor && <>
      {advancing && <p>{executor.name} 将制定计划、发布进展、汇总结果并在需要时请你决定。</p>}
      <details className="sb-member">
        <summary>查看职责与工作方式</summary>
        <p>{executor.role}</p>
      </details>
      {!advancing && <label className="sb-permission"><input type="checkbox" checked={collaborate}
        onChange={e => onChange({ agentId, collaborate: e.target.checked, consultantIds: [] })}/>
        允许协作，在黑板发布发现或向我提问</label>}
      {collaborate && <div className="sb-consultants">
        {advancing && <>
          <label className="sb-permission"><input type="checkbox" checked={value.autonomous}
            onChange={e => onChange({ ...value, autonomous: e.target.checked })} />自主分工并自动继续</label>
          {value.autonomous && <small>负责人可并行分工、邀请持续参与、收齐反馈后自动再开调查。重启会核对等待，不重放中断的调用。交付、停止或转交后授权结束。</small>}
        </>}
        <strong>{advancing ? '允许协作的同事' : '允许咨询的成员'}</strong>
        <small>不勾选则只与你协作。{value.autonomous ? '调查成员共享工作和黑板，可向获准同事私下咨询。回信不自动公开。' : advancing ? '可私下咨询，或请同事读取工作和黑板，署名公开复核。' : '只发送咨询问题，回复不自动公开。'}{project ? '同事可只读同一项目。' : '同事不能读取文件。'}不能转派。</small>
        {agents.filter(a => a.id !== agentId).map(a => <label key={a.id} className="sb-permission">
          <input type="checkbox" checked={consultantIds.includes(a.id)} onChange={e => onChange({
            ...value, consultantIds: e.target.checked ? [...consultantIds, a.id] : consultantIds.filter(id => id !== a.id),
          })}/><span>{a.name} · {modelName(a)}{advancing?.includes(a.id) && ' · 持续参与'}</span>
        </label>)}
      </div>}
      <div className="sb-scope"><LockKeyhole/><div>
        {executor.name} {project ? '只读所选项目，不改文件、不执行命令。' : '根据已有材料调研，不读取本地文件、不联网检索。'}工作内容、黑板{project && '和读取的证据'}会发给 {modelName(executor)}。
        {lab ? '本次使用模拟模型，不产生实际费用。' : <strong>启动会调用模型，可能产生费用。{value.autonomous && '自动继续会多次调用模型。'}{consultantIds.length > 0 && '协作还会调用获准成员的模型。'}</strong>}
      </div></div>
    </>}
  </div>
}

export type Editor = { kind: 'project' } | { kind: 'agent'; agent?: Agent } | { kind: 'task' }

type Props = {
  editor: Editor
  desk: Desk
  project?: Project
  close: () => void
  refresh: () => Promise<void>
  saved: (route: string) => void
}

type Submission = { state: 'editing'; error?: string } | { state: 'saving' } | { state: 'recorded'; route: string; error: string }
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export function EditorDialog({ editor, desk, project, close, refresh, saved }: Props) {
  const practice = desk.practice === 'active'
  const [chosen, choose] = useState(String(project?.id ?? ''))
  const selectedProject = desk.projects.find(p => p.id === Number(chosen))
  const [assignment, assign] = useState(() => initialAssignment(null))
  const [submission, setSubmission] = useState<Submission>({ state: 'editing' })
  const busy = submission.state === 'saving'
  const agent = editor.kind === 'agent' ? editor.agent : undefined
  const title = { project: '添加本地项目', agent: agent ? '编辑 Agent' : '新建 Agent', task: '交代工作' }[editor.kind]
  const canDelegate = assignment.agentId !== null
  if (practice && editor.kind !== 'task') return <Modal title={title} close={close}>
    <p className="notice">演练仅使用示例目录和模拟成员。</p>
  </Modal>

  async function save(form: FormData, action: 'record' | 'delegate') {
    setSubmission({ state: 'saving' })
    let route: string
    let savedError = ''
    try {
      const data = Object.fromEntries(form)
      if (editor.kind === 'agent') {
        const { provider, model } = JSON.parse(String(data.choice))
        const { id } = await api('/agents' + (agent ? '/' + agent.id : ''), {
          name: data.name, role: data.role, provider, model,
        })
        route = 'agents/' + id
      } else {
        const projectId = data.path !== undefined ? (await api('/projects', { path: data.path })).id : Number(chosen) || null
        if (editor.kind === 'project') route = 'project/' + projectId
        else {
          const { goal, context, criteria, priority } = data
          const { id } = await api('/tasks', { goal, context, criteria, priority, projectId, agentId: assignment.agentId })
          route = 'desk/' + id
          if (action === 'delegate') {
            try {
              const run = await api(`/tasks/${id}/runs`, { ...assignment, requestId: crypto.randomUUID() })
              route += '/' + run.id
            } catch (e) { savedError = '工作已记录，未能确认委派结果。请打开原工作核对。' + message(e) }
          }
        }
      }
    } catch (e) {
      setSubmission({ state: 'editing', error: message(e) })
      return
    }
    try { await refresh() }
    catch (e) { savedError ||= '已保存，但未能刷新工作区。' + message(e) }
    if (savedError) setSubmission({ state: 'recorded', route, error: savedError })
    else saved(route)
  }

  if (submission.state === 'recorded') return <Modal title={title} close={close}>
    <div className="sb-result">
      <div role="alert">{submission.error}</div>
      <button className="primary" onClick={() => saved(submission.route)}>{editor.kind === 'task' ? '打开原工作' : '查看已保存的内容'}</button>
    </div>
  </Modal>

  return <Modal title={title} close={busy ? () => {} : close}>
    <form className="sb-editor" aria-busy={busy} onSubmit={e => {
      e.preventDefault()
      void save(new FormData(e.currentTarget), 'record')
    }}>
      <fieldset disabled={busy}>
        {editor.kind === 'agent' ? <AgentFields agent={agent}/> : editor.kind === 'project' ? <Folders/> : <>
          <label>工作目标<textarea className="sb-goal" data-initial-focus name="goal" required rows={4}
            placeholder="想弄清什么，或希望得到什么结果？"/></label>
          <details className="sb-options">
            <summary>背景、验收要求与优先级</summary>
            <div>
              <label>背景<textarea name="context" rows={2} placeholder="相关现象、已知线索或调查范围"/></label>
              <label>验收要求<textarea name="criteria" rows={2} placeholder="需要哪些依据？怎样判断工作完成？"/></label>
              <label>优先级<select aria-label="优先级" name="priority" defaultValue="普通"><option>高</option><option>普通</option><option>低</option></select></label>
            </div>
          </details>
          <label>项目<select aria-label="项目" value={chosen} onChange={e => choose(e.target.value)}>
            <option value="">独立工作（不关联项目）</option>
            {desk.projects.map(p => <option key={p.id} value={p.id}>{p.name} · {p.path}</option>)}
            {!practice && <option value="new">＋ 添加本地项目</option>}
          </select></label>
          {selectedProject && <small className="sb-project-path">{selectedProject.path}</small>}
          {chosen === 'new' && <Folders/>}
          <Assignment project={!!chosen} agents={desk.agents} value={assignment} onChange={assign} lab={desk.lab}/>
          <small>你仍是负责人。仅记录不调用模型。{!canDelegate ? '建档后可以转交负责人，或选执行者直接委派。' : '协作授权只用于本次委派。'}</small>
        </>}
      </fieldset>
      {busy && <small role="status">正在保存…</small>}
      {submission.state === 'editing' && submission.error && <div role="alert">{submission.error}</div>}
      <footer className="sb-actions">
        <button type="button" className="quiet" disabled={busy} onClick={close}>取消</button>
        {editor.kind === 'task' ? <>
          <button type="submit" className={canDelegate ? '' : 'primary'} disabled={busy}>仅记录</button>
          <button type="button" className={canDelegate ? 'primary' : ''} disabled={busy || !canDelegate} onClick={e => {
            const form = e.currentTarget.form!
            if (form.reportValidity()) void save(new FormData(form), 'delegate')
          }}>委派调查</button>
        </> : <button type="submit" className="primary" disabled={busy}>{editor.kind === 'agent' ? '保存 Agent' : '添加项目'}</button>}
      </footer>
    </form>
  </Modal>
}

function AgentFields({ agent }: { agent?: Agent }) {
  const [models, setModels] = useState<Model[]>()
  const [error, setError] = useState('')
  const [query, search] = useState('')
  const [choice, select] = useState(agent ? JSON.stringify({ provider: agent.provider, model: agent.model }) : '')
  useEffect(() => { api('/models').then(setModels).catch(e => setError(message(e))) }, [])
  const matches = models?.filter(m => `${m.provider}/${m.model}`.toLowerCase().includes(query.trim().toLowerCase())) ?? []
  return <>
    <label>名称<input data-initial-focus name="name" required defaultValue={agent?.name} placeholder="例如，架构调查员"/></label>
    <label>职责与工作方式<textarea name="role" rows={4} required defaultValue={agent?.role} placeholder="擅长什么？调查时应重点关注什么？"/></label>
    {error ? <div role="alert">{error}</div> : !models ? <small>正在读取 Pi 模型配置…</small> : !models.length ?
      <p className="notice">未发现已配置的模型。请在 Pi 中登录或配置 models.json，然后重新打开此窗口。你仍可记录工作。</p> :
      models.length > 12 && <input aria-label="筛选模型" placeholder="按提供方或模型名筛选" value={query} onChange={e => search(e.target.value)}/>}
    <label>执行模型<select name="choice" aria-label="执行模型" required value={choice} onChange={e => select(e.target.value)}>
      <option disabled value="">{models?.length && !matches.length ? '没有匹配的模型' : '选择 Pi 模型'}</option>
      {choice && !matches.some(m => JSON.stringify(m) === choice) && <option value={choice}>{modelName(JSON.parse(choice))}（当前选择）</option>}
      {matches.map(m => <option key={JSON.stringify(m)} value={JSON.stringify(m)}>{modelName(m)}</option>)}
    </select></label>
    <div className="sb-scope"><LockKeyhole/>独立工作不读文件。项目调查可只读所选目录。保存成员不调用模型。</div>
  </>
}

function Folders() {
  const [path, setPath] = useState('')
  const [list, setList] = useState<{ parent: string | null; folders: string[] }>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  async function open(target: string) {
    setLoading(true)
    setError('')
    setList(undefined)
    setPath(target)
    try {
      const data = await api('/folders?path=' + encodeURIComponent(target))
      setList(data)
      setPath(data.path)
    } catch (e) { setError(message(e)) }
    finally { setLoading(false) }
  }
  return <div className="sb-folders">
    <label>工作目录<input data-initial-focus name="path" required readOnly={loading} placeholder="粘贴本机绝对路径，或浏览目录"
      value={path} onChange={e => { setPath(e.target.value); setList(undefined); setError('') }}/></label>
    <div className="line">
      <button type="button" disabled={loading} onClick={() => open(path)}><FolderOpen/>{loading ? '正在读取…' : '浏览目录'}</button>
      {list?.parent && <button type="button" onClick={() => open(list.parent!)}><ArrowUp/>上一级</button>}
    </div>
    {list && <div className="sb-folder-list">{list.folders.map(folder => <button type="button" key={folder} onClick={() => open(folder)}>
      <Folder/><span>{folder.split(/[\\/]/).pop()}</span><ChevronRight/></button>)}{!list.folders.length && <small>没有子目录</small>}</div>}
    {error && <div role="alert">{error}</div>}
    <small>只登记路径，不复制文件。请选择可信的项目目录。</small>
  </div>
}
