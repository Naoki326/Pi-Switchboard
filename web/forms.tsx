import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUp, ChevronRight, Folder, FolderOpen, LockKeyhole, X } from 'lucide-react'
import { attempt, deliveries, taskLink } from './work.ts'
import type { Agent, CodeStart, Crew, Desk, Model, Project } from '../src/model.ts'
import { PresetPicker } from './selection.tsx'
import './forms.css'

export class ApiError extends Error {
  readonly code: string | null
  constructor(message: string, code: string | null) {
    super(message)
    this.code = code
  }
}

export async function api(path: string, body?: object, options?: Pick<RequestInit, 'keepalive'>) {
  const response = await fetch('./api' + path, body && {
    ...options, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!response.ok) throw new ApiError(await response.text(), response.headers.get('X-Switchboard-Error-Code'))
  return response.json()
}

export function FastButton({ enabled, disabled, toggle }: { enabled: boolean; disabled?: boolean; toggle: () => void }) {
  return <button type="button" className="codex-fast" aria-label="Codex Fast" aria-pressed={enabled}
    title="支持 Fast 的模型从下次请求起生效" disabled={disabled} onClick={toggle}>
    ⚡ Fast {enabled ? '开' : '关'}
  </button>
}

export function Modal({ title, close, dismiss, children }: { title: string; close: () => void; dismiss?: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    const trigger = document.activeElement
    dialog.showModal()
    dialog.querySelector<HTMLElement>('[data-initial-focus]')?.focus()
    return () => {
      dialog.close()
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({preventScroll:true})
    }
  }, [])
  return <dialog ref={ref} onCancel={e => { e.preventDefault(); (dismiss ?? close)() }} aria-label={title}>
    <header><h2>{title}</h2><button type="button" aria-label="关闭" onClick={close}><X/></button></header>
    {children}
  </dialog>
}

export type AssignmentValue = { agentId: number | null; presetId: string | null }

export function initialAssignment(agentId: number | null, presetId: string | null = null): AssignmentValue {
  return { agentId, presetId }
}

const modelName = ({ provider, model }: Model) => `${provider} / ${model}`

function crewAgents(agents: Agent[], crew: Crew) {
  return agents.filter(a => crew.members.some(m => m.agentId === a.id))
}

export function Assignment({ agents, crew, checkBy, value, onChange, lab, project, advancing, revision, inspection }: {
  inspection?: boolean
  crew?: Crew
  checkBy?: number | null
  project: boolean
  revision?: string | null
  advancing?: number[]
  agents: Agent[]
  value: AssignmentValue
  onChange: (v: AssignmentValue) => void
  lab: boolean
}) {
  const { agentId } = value
  const team = crew ? crewAgents(agents, crew) : agents
  const colleagues = agents.filter(a => a.id !== agentId && (a.id === checkBy || !crew || team.includes(a)))
  const executor = agents.find(a => a.id === agentId)
  return <div className="sb-assignment">
    {crew && <div className="sb-crew-brief" role="group" aria-label="协作说明">
      <strong>交办团队 · {crew.name}</strong>
      {crew.members.map(({ agentId, duty }) => {
        const member = team.find(a => a.id === agentId)
        return member && <span key={agentId}>{member.name}{agentId === crew.leadId && '（团队负责人）'}{duty && ` · ${duty}`}</span>
      })}
      {crew.habit && <span>协作习惯：{crew.habit}</span>}
    </div>}
    {!advancing && <label>执行者<select aria-label="执行者" value={agentId ?? ''} disabled={!agents.length}
      onChange={e => onChange(initialAssignment(Number(e.target.value) || null))}>
      {(!crew || !executor) && <option value="">{agents.length ? '稍后选择' : '暂无成员，可先记录工作'}</option>}
      {agents.map(a => <option key={a.id} value={a.id}>{a.name}{!a.presets?.length && ' · ' + modelName(a)}</option>)}
    </select></label>}
    {executor && <>
      {advancing && <p>{executor.name} 将制定计划、发布进展、汇总结果并在需要时请你决定。</p>}
      <PresetPicker agent={executor} value={value.presetId} change={id => onChange({ agentId, presetId: id ?? null })}/>
      <details className="sb-member">
        <summary>查看职责与工作方式</summary>
        <p>{executor.role}</p>
      </details>
      {colleagues.length > 0 && <details className="sb-member">
        <summary>可协作的同事 · {colleagues.length} 人</summary>
        {colleagues.map(a => <p key={a.id}>{a.name} · {modelName(a)}{advancing?.includes(a.id) && ' · 持续参与'}</p>)}
      </details>}
      <div className="sb-scope"><LockKeyhole/><div>
        {inspection ? '只读核对旧验收版本的隔离副本，不开发、不运行命令。' : project ? <>
          {revision ? `从版本 ${revision.slice(0, 12)} 的独立副本继续。` : '在项目独立副本中工作，包含未提交和未忽略的新文件。请先移走敏感信息。'}
          可修改文件、断网运行命令，不会改原目录、合并或部署。
        </> : '独立工作不访问本机目录。'}
        {advancing && '负责人可并行分工、收齐反馈后自动继续。'}
        工作材料{(project || inspection) && '和代码'}会发给执行者{!inspection && colleagues.length > 0 && '及参与协作的成员'}使用的模型。
        {lab ? '模拟模型，不计费。' : <strong>启动后可能多次调用模型并产生费用。</strong>}
      </div></div>
    </>}
  </div>
}

export type Editor = { kind: 'project' } | { kind: 'agent'; agent?: Agent } | { kind: 'task'; startFrom?: CodeStart }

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

export function CodeOrigin({ desk, start, preview, detached }: { desk: Desk; start: CodeStart; preview?: boolean; detached?: boolean }) {
  const task = desk.tasks.find(t => t.id === start.taskId)
  const run = task?.runs.find(r => r.id === start.runId && r.revision === start.tree)
  if (!task || !run) return <div role="alert">找不到指定的来源交付，请核对代码起点。</div>
  return <div className="sb-origin">
    <span>{detached ? '历史代码起点（不用于当前项目）' : '代码起点'} · #{task.id} {task.goal}</span>
    <div className="line">
      <span>{attempt(task, run.id)}执行的交付 · {run.executor} · <code title={start.tree}>{start.tree.slice(0, 12)}</code>{run.rejectedAt && ' · 已退回'}</span>
      <a href={taskLink(task, run.id)} target={preview ? '_blank' : undefined} rel="noopener">查看原版</a>
    </div>
  </div>
}

function taskAssignment(crews: Crew[], crewId?: number | null) {
  const crew = crews.find(c => c.id === crewId)
  return { crewId: crewId ?? null, crewRevision: crew?.revision, assignment: initialAssignment(crew?.leadId ?? null) }
}

export function resourceKey({ id, revision }: Project['resources'][number]) {
  return `${id}:${revision}`
}

export function selectedResource(project: Project | undefined, key: string) {
  const items = project?.resources ?? []
  return items.length === 1 ? items[0] : items.find(r => resourceKey(r) === key)
}

export function resourceChoice(project: Project | undefined, key: string) {
  const item = selectedResource(project, key)
  return item ? { id: item.id, revision: item.revision } : null
}

export function ResourcePicker({ project, value, change }: { project: Project; value: string; change: (key: string) => void }) {
  if (project.resources.length < 2) return null
  return <label>本次执行资源<select value={value} onChange={e => change(e.target.value)}>
    <option value="">只讨论，不使用目录</option>
    {project.resources.map(r => <option key={r.id} value={resourceKey(r)}>{r.path}</option>)}
  </select></label>
}

export function EditorDialog({ editor, desk, project, close, refresh, saved }: Props) {
  const practice = desk.practice === 'active'
  const [chosen, choose] = useState(String(project?.id ?? ''))
  const selectedProject = desk.projects.find(p => p.id === Number(chosen))
  const [resourceKey, selectResource] = useState('')
  const resource = resourceChoice(selectedProject, resourceKey)
  const [startFrom, setStart] = useState(editor.kind === 'task' ? editor.startFrom : undefined)
  const versions = editor.kind === 'task' && selectedProject ? desk.tasks
    .filter(t => t.projectId === selectedProject.id)
    .flatMap(task => deliveries(task).filter(r => r.access === 'develop' && r.sourceProjectId === selectedProject.id && r.revision).map(run => ({
      start: { taskId: task.id, runId: run.id, tree: run.revision! },
      label: `#${task.id} · ${attempt(task, run.id)}执行 · ${run.revision!.slice(0, 12)} · ${run.executor} · ${task.goal}${run.rejectedAt ? '（已退回）' : ''}`,
    }))) : []
  const missing = startFrom && !versions.some(({ start }) => start.runId === startFrom.runId && start.tree === startFrom.tree)
  const crews = desk.crews ?? []
  const defaultId = selectedProject?.defaultCrewId
  const [draft, setDraft] = useState(() => taskAssignment(crews, editor.kind === 'task' ? defaultId : null))
  const { crewId, crewRevision, assignment } = draft
  const crew = crews.find(c => c.id === crewId)
  const stale = crewId !== null && (!crew || crew.revision !== crewRevision)
  const members = crew ? crewAgents(desk.agents, crew) : []
  const invalidCrew = stale || (!!crew && (members.length !== crew.members.length || !members.some(a => a.id === crew.leadId)))
  const agents = crewId === null ? desk.agents : invalidCrew ? [] : members
  const clearDefault = defaultId != null && (defaultId === crewId || crewId === null)
  const [codexFast, setCodexFast] = useState(false)
  const [submission, setSubmission] = useState<Submission>({ state: 'editing' })
  const busy = submission.state === 'saving'
  const agent = editor.kind === 'agent' ? editor.agent : undefined
  const title = { project: '添加本地项目', agent: agent ? '编辑 Agent' : '新建 Agent', task: '交代工作' }[editor.kind]
  const canDelegate = !invalidCrew && assignment.agentId !== null
  const lead = canDelegate ? agents.find(a => a.id === assignment.agentId) :
    agents.find(a => a.role.includes('总管')) ?? agents[0]
  const request = useRef<{ key: string; id: string } | null>(null)
  if (practice && editor.kind !== 'task') return <Modal title={title} close={close}>
    <p className="notice">演练仅使用示例目录和模拟成员。</p>
  </Modal>

  async function saveDefault() {
    if (!selectedProject) return
    setSubmission({ state: 'saving' })
    try {
      await api(`/projects/${selectedProject.id}/default-crew`, { crewId: clearDefault ? null : crewId })
      await refresh()
      setSubmission({ state: 'editing' })
    } catch (e) { setSubmission({ state: 'editing', error: message(e) }) }
  }

  async function save(form: FormData, action: 'record' | 'delegate' | 'advance') {
    if (busy || missing || invalidCrew) return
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
        const added: Project | undefined = data.path !== undefined ? await api('/projects', { create: true, name: data.projectName, path: data.path }) : undefined
        const projectId = added ? added.id : Number(chosen) || null
        if (editor.kind === 'project') route = 'project/' + projectId
        else {
          const { goal, context, criteria, priority } = data
          const input = {
            goal, context, criteria, priority, projectId, independent: projectId === null || undefined, startFrom, codexFast,
            ...assignment, ...(crew && { crewId, crewRevision }),
          }
          const advance = action === 'advance'
          if (advance && lead) input.agentId = lead.id
          const selection = selectedProject && !startFrom ? { resource } : {}
          const key = JSON.stringify({ ...input, ...selection })
          if (advance && request.current?.key !== key) request.current = { key, id: crypto.randomUUID() }
          const { id } = advance ? await api('/tasks/advance', { ...input, ...selection, requestId: request.current!.id }) : await api('/tasks', input)
          route = 'desk/' + id
          if (action === 'delegate') {
            try {
              const run = await api(`/tasks/${id}/runs`, { ...assignment, ...selection, requestId: crypto.randomUUID() })
              route += '/' + run.id
            } catch (e) { savedError = '工作已记录，未能确认委派结果。请打开已建的新工作核对。' + message(e) }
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
      <button className="primary" onClick={() => saved(submission.route)}>{editor.kind === 'task' ? '打开已建的新工作' : '查看已保存的内容'}</button>
    </div>
  </Modal>

  return <Modal title={title} close={busy ? () => {} : close}>
    <form className="sb-editor" aria-busy={busy} onSubmit={e => {
      e.preventDefault()
      void save(new FormData(e.currentTarget), 'record')
    }}>
      <fieldset disabled={busy}>
        {editor.kind === 'agent' ? <AgentFields agent={agent}/> : editor.kind === 'project' ? <>
          <label>项目名称<input data-initial-focus name="projectName" placeholder="例如：动画。留空时使用目录名" /></label>
          <Folders optional />
        </> : <>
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
          <label>项目<select aria-label="项目" value={chosen} onChange={e => {
            const id = e.target.value
            choose(id)
            selectResource('')
            setStart(undefined)
            const next = desk.projects.find(p => p.id === Number(id))?.defaultCrewId
            if (crewId !== null || next != null) setDraft(taskAssignment(crews, next))
          }}>
            <option value="">独立工作（不关联项目）</option>
            {desk.projects.map(p => <option key={p.id} value={p.id}>{p.name} · {p.path ?? `#${p.id}`} </option>)}
            {!practice && <option value="new">＋ 添加本地项目</option>}
          </select></label>
          {selectedProject && !startFrom && <ResourcePicker project={selectedProject} value={resourceKey} change={selectResource} />}
          {selectedProject?.path && <small className="sb-project-path">{selectedProject.path}</small>}
          {!!selectedProject?.resources.length && <label>代码起点<select aria-label="代码起点" value={startFrom?.runId ?? ''}
            onChange={e => setStart(versions.find(v => v.start.runId === e.target.value)?.start)}>
            <option value="">当前项目源码（执行时读取）</option>
            {missing && <option disabled value={startFrom.runId}>原版不可用，请重新选择</option>}
            {versions.map(({ start, label }) => <option key={start.runId} value={start.runId}>{label}</option>)}
          </select></label>}
          {startFrom && <>
            <CodeOrigin desk={desk} start={startFrom} preview/>
            <small>只沿用代码。新工作有自己的负责人、讨论和验收，原工作不变。</small>
          </>}
          {chosen === 'new' && <Folders/>}
          {desk.codexFastProviders && <div className="line">
            <FastButton enabled={codexFast} toggle={() => setCodexFast(!codexFast)}/>
            <small>用于整项工作及其子任务</small>
          </div>}
          {crews.length > 0 || crewId !== null || defaultId != null ? <div className="sb-crew-choice">
            <label>执行团队<select aria-label="执行团队" value={stale ? 'stale' : crewId ?? ''}
              onChange={e => setDraft(taskAssignment(crews, Number(e.target.value) || null))}>
              <option value="">不选团队</option>
              {stale && <option disabled value="stale">{crew?.name ?? '所选团队'}已变更，请重新选择</option>}
              {crews.map(c => <option key={c.id} value={c.id}>{c.name}{c.id === defaultId && '（项目常用）'}</option>)}
            </select></label>
            {selectedProject && (clearDefault || crew && !invalidCrew) && <button type="button" onClick={saveDefault}>
              {clearDefault ? '取消项目常用' : '设为项目常用'}
            </button>}
            {invalidCrew ? <div role="alert">团队已变更或有成员不可用，请重新选择，或去「团队」页调整。</div> :
              selectedProject && crewId !== (defaultId ?? null) && <small>改选只影响本次交办。</small>}
          </div> : <small>可在「团队」页创建执行团队，或直接选择执行者。</small>}
          {!invalidCrew && <Assignment revision={startFrom?.tree} project={!!resource || !!startFrom || chosen === 'new'} agents={agents} crew={crew}
            value={assignment} onChange={assignment => setDraft({ ...draft, assignment })} lab={desk.lab}/>}
          <small>仅记录不调用模型。直接委派时你仍是负责人。</small>
          {lead && <small>自主推进由{lead.name}负责，可更换上方执行者。系统会分工、复核并在中断后接续。{!canDelegate && !desk.lab && '工作材料会发给参与成员的模型，可能多次计费。'}</small>}
        </>}
      </fieldset>
      {busy && <small role="status">正在保存…</small>}
      <footer className="sb-actions">
        {submission.state === 'editing' && submission.error && <div role="alert">{submission.error}</div>}
        <button type="button" className="quiet" disabled={busy} onClick={close}>取消</button>
        {editor.kind === 'task' ? <>
          <button type="submit" className={lead ? '' : 'primary'} disabled={busy || missing || invalidCrew}>仅记录</button>
          <button type="button" disabled={busy || missing || !canDelegate} onClick={e => {
            const form = e.currentTarget.form!
            if (form.reportValidity()) void save(new FormData(form), 'delegate')
          }}>委派工作</button>
          {lead && <button type="button" className="primary" disabled={busy || missing} onClick={e => {
            const form = e.currentTarget.form!
            if (form.reportValidity()) void save(new FormData(form), 'advance')
          }}>自主推进</button>}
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
  useEffect(() => {
    api('/models?defaults=1').then(({ models, defaultModel }) => {
      setModels(models)
      if (!agent && defaultModel) select(JSON.stringify(defaultModel))
    }).catch(e => setError(message(e)))
  }, [])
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
    <div className="sb-scope"><LockKeyhole/>成员默认共享工作台工具。保存后可在「能力与预设」中单独调整，不会调用模型。</div>
  </>
}

function Folders({ optional = false }: { optional?: boolean }) {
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
    <label>工作目录{optional && '（可选）'}<input data-initial-focus={!optional || undefined} name="path" required={!optional} readOnly={loading} placeholder="粘贴本机绝对路径，或浏览目录"
      value={path} onChange={e => { setPath(e.target.value); setList(undefined); setError('') }}/></label>
    <div className="line">
      <button type="button" disabled={loading} onClick={() => open(path)}><FolderOpen/>{loading ? '正在读取…' : '浏览目录'}</button>
      {list?.parent && <button type="button" onClick={() => open(list.parent!)}><ArrowUp/>上一级</button>}
    </div>
    {list && <div className="sb-folder-list">{list.folders.map(folder => <button type="button" key={folder} onClick={() => open(folder)}>
      <Folder/><span>{folder.split(/[\\/]/).pop()}</span><ChevronRight/></button>)}{!list.folders.length && <small>没有子目录</small>}</div>}
    {error && <div role="alert">{error}</div>}
    <small>{optional ? '可以先讨论，之后再接入素材库或代码仓。' : '只登记路径，不复制文件。请选择可信的项目目录。'}</small>
  </div>
}
