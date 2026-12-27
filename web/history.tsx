import { useEffect, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Check, CircleCheck, MessageSquarePlus, Activity as Pulse, BookOpen, Clock3, FileText, FolderOpen, LoaderCircle, MessageSquareText, Search, Send, Square, UserPlus } from 'lucide-react'
import type { Activity, Agent, RunSummary, Task, Project } from '../src/model.ts'
import { Board } from './board.tsx'
import { api, Modal } from './forms.tsx'
import './history.css'

export const time = (date: string) => new Date(date).toLocaleString('zh-CN', { hour12: false })
export const states = { running: '执行中', succeeded: '执行成功', failed: '执行失败', stopped: '已停止', interrupted: '已中断' }
const tools = new Map<string, [string, typeof Pulse]>([
  ['consult', ['定向咨询', Send]], ['post_board', ['发布发现', MessageSquareText]],
  ['read_board', ['查看黑板', BookOpen]], ['ask_human', ['请求决定', MessageSquarePlus]],
  ['ls', ['列出目录', FolderOpen]], ['read', ['读取文件', BookOpen]],
  ['grep', ['搜索文本', Search]], ['note', ['阶段说明', MessageSquareText]],
])

export function elapsed(run: RunSummary) {
  const seconds = Math.max(0, Math.floor(((run.endedAt ? Date.parse(run.endedAt) : Date.now()) - Date.parse(run.startedAt)) / 1000))
  return seconds < 60 ? seconds + ' 秒' : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
}

type Props = {
  task: Task
  initialRun?: string
  openRun: (id: string) => void
  agents: Agent[]
  projects: Project[]
  newAgent: () => void
  refresh: () => Promise<void>
}

export function History({ task, agents, projects, newAgent, refresh, initialRun, openRun }: Props) {
  const { runs } = task
  const [intent, setIntent] = useState<{ action: 'more' | 'accept'; id: string }>()
  const dialog = intent?.action
  const run = runs.find(r => r.id === (intent?.id || initialRun || task.acceptedRunId)) ?? runs.find(r => r.status === 'running') ?? runs[0]
  const focus = useRef<'history' | 'dialog' | 'left'>('history')
  useEffect(() => () => { focus.current = 'left' }, [])
  function show(action?: 'more' | 'accept') {
    focus.current = action ? 'dialog' : 'history'
    setIntent(action && { action, id: run.id })
  }
  const [question, ask] = useState('')
  const [collaborate, enable] = useState(false)
  const [consultantIds, allow] = useState<number[]>([])
  const requestForDecision = task.board.find(e => e.kind === 'question' && e.runId === run?.id)
  const pending = task.board.some(e => e.kind === 'question' && !e.answer)
  const success = run?.status === 'succeeded' && !requestForDecision
  const report = useReport(run)
  const attempt = runs.length - runs.indexOf(run)
  const source = runs.findIndex(r => r.id === run?.sourceRunId)
  const canDelegate = !pending && !task.acceptedAt && task.projectId && !runs.some(r => r.status === 'running')
  const [executor, choose] = useState(run?.agentId ?? task.agentId)
  const agent = agents.find(a => a.id === executor)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = useRef('')
  const [stopping, stop] = useState('')
  async function submit(path: string, data: object, done: (id: string) => void) {
    setBusy(true); setError('')
    try {
      const response = await api(path, data)
      await refresh()
      done(response.id)
    } catch (e) { setError(e instanceof Error ? e.message : '操作失败') }
    finally { setBusy(false) }
  }
  function dispatch() {
    request.current ||= crypto.randomUUID()
    const followUp = dialog === 'more' ? { question, sourceRunId: run.id } :
      run?.sourceRunId ? { question: run.question, sourceRunId: run.sourceRunId } : {}
    void submit(`/tasks/${task.id}/runs`, { requestId: request.current, agentId: executor, collaborate, consultantIds, ...followUp }, id => {
      if (focus.current === 'left') return
      openRun(id)
      close()
      ask('')
    })
  }
  const picker = <label className="flex">执行者<select value={executor ?? ''} onChange={e => { choose(Number(e.target.value)); allow([]); request.current = '' }}>
    <option disabled value="">选择一位 Agent</option>
    {agents.map(a => <option key={a.id} value={a.id}>{a.name} · {a.provider} / {a.model}</option>)}
  </select></label>
  const scope = <>{agent && <p>{agent.role}</p>}
    <div className="cooperate">
      <label><input type="checkbox" checked={collaborate} onChange={e => {
        enable(e.target.checked); allow([]); request.current = ''
      }}/>允许协作，发布发现或向我提问</label>
      {collaborate && <div className="members">
        <small>勾选可主动咨询的成员。被咨询者可以只读同一项目并回复，不能转派。留空则只与你协作。</small>
        {agents.filter(a => a.id !== executor).map(a => <label key={a.id}>
          <input type="checkbox" checked={consultantIds.includes(a.id)} onChange={e => {
            allow(e.target.checked ? [...consultantIds, a.id] : consultantIds.filter(id => id !== a.id))
            request.current = ''
          }}/>{a.name} · {a.provider} / {a.model}
        </label>)}
      </div>}
    </div>
    <small>只读调查。任务、黑板与工具证据会发送给执行模型。咨询还会调用所选成员的模型，可能产生费用。</small></>
  const close = () => { show(); setError(''); enable(false); allow([]); request.current = '' }
  return <>
    {!task.projectId && !task.acceptedAt && <div className="notice">
      <p>旧版任务没有工作目录。原调查仅为模拟样本，关联项目后可重新委派。</p>
      <select aria-label="关联项目" value="" onChange={e => void submit(`/tasks/${task.id}/project`,
        { projectId: Number(e.target.value) }, () => {})}>
        <option disabled value="">选择已添加的本地项目</option>
        {projects.map(p => <option key={p.id} value={p.id}>{p.path}</option>)}
      </select>
    </div>}
    {task.acceptedAt && <div className="line verdict"><CircleCheck/>已验收
      <strong>{task.acceptedRunId && '第 ' + (runs.length - runs.findIndex(r => r.id === task.acceptedRunId)) + ' 次成果'}</strong>
      <small className="end">我 · {time(task.acceptedAt)}</small></div>}
    <Board task={task} refresh={refresh} select={id => { if (focus.current === 'history') openRun(id) }}/>
    {canDelegate && !requestForDecision && (!success || !run.agentId) && <div className="dispatch">
      {agents.length ? <>
        <div className="line">{picker}
          <button className="primary" disabled={!agent || busy} onClick={dispatch}><Send/>{run?.sourceRunId ? '重新补充' : run ? '再次委派' : '委派调查'}</button></div>
        {scope}
      </> : <><h3>还没有执行者</h3><p>先为调查指定一位有职责和模型的 Agent。</p>
        <button onClick={newAgent} className="outline"><UserPlus/>添加 Agent</button></>}
    </div>}
    {!dialog && error && <div role="alert">{error}</div>}
    {run && <section className="history">
      <div className="line runhead">
        <h2>执行记录</h2>
        <select aria-label="切换执行记录" value={run.id} onChange={e => {
          openRun(e.target.value)
        }}>
          {runs.map((r, i) => <option key={r.id} value={r.id}>第 {runs.length - i} 次{r.question ? '补充' : '调查'}{r.id !== run.id && ' · ' + r.executor + ' · ' + states[r.status]}</option>)}
        </select>
        {canDelegate && success && run.agentId && report.data && <div className="line end">
          <button className="outline" onClick={() => { choose(run.agentId); show('more') }}><MessageSquarePlus/>要求补充</button>
          <button className="primary" onClick={() => show('accept')}><Check/>验收任务</button>
        </div>}
        {run.status === 'running' && <button className="danger outline end" disabled={busy || stopping === run.id} onClick={() => {
          void submit(`/runs/${run.id}/stop`, {}, () => stop(run.id))
        }}><Square/>{stopping === run.id ? '正在中止…' : '中止本次执行'}</button>}
      </div>
      <div className="line facts">
        <span className={'pill ' + run.status}>{run.status === 'running' && <LoaderCircle className="spin"/>}{requestForDecision ? '已提出问题' : states[run.status]}</span>
        <span>执行者 <strong title={run.role ?? ''}>{run.executor}</strong></span>
        {run.model ? <code>{run.provider} / {run.model}</code> : '旧版模拟样本'}
        <span><Clock3/> {run.status === 'interrupted' ? '重启时确认中断' : elapsed(run)}</span>
      </div>
      {run.replyTo && <p className="notice">依据你的答复继续　{task.board.find(e => e.id === run.replyTo)?.answer}</p>}
      {run.error && <div role="alert">{run.error}</div>}
      {run.status === 'interrupted' && <p className="notice">服务退出，调查已中断。已有记录保留，未自动重试。</p>}
      {run.question && <p className="notice">{source >= 0 && `基于第 ${runs.length - source} 次成果 · `}补充要求　{run.question}</p>}
      {report.error ? <div className="line" role="alert">报告加载失败，请重新获取执行记录。
        <button className="outline end" onClick={report.reload}>重新加载</button>
      </div> : report.data ? <Report key={run.id} run={run} data={report.data} asked={!!requestForDecision}/> : <small>正在加载执行记录…</small>}
    </section>}
    {dialog && <Modal title={dialog === 'more' ? '要求补充' : '验收任务'} close={close}>
      <form onSubmit={e => {
        e.preventDefault()
        if (dialog === 'more') dispatch()
        else void submit(`/tasks/${task.id}/accept`, { runId: run.id }, close)
      }}>
        <h3>{task.goal}</h3>
        <div className="notice">第 {attempt} 次成果 · {run.executor} · {time(run.startedAt)}</div>
        {dialog === 'more' ? <>
          <label>补充要求<textarea required autoFocus value={question} onChange={e => { ask(e.target.value); request.current = '' }}
            placeholder="还要查什么？将附上任务说明和本次成果。"/></label>
          {picker}{scope}
        </> : <>
          <p>验收要求　{task.criteria || '未填写'}</p>
          <p>以这次成果结束任务？验收后保留全部记录，不再委派。</p>
        </>}
        {error && <div role="alert">{error}</div>}
        <footer><button type="button" onClick={close}>取消</button>
          <button className="primary" disabled={busy || (dialog === 'more' && (!agent || !question.trim()))}>
            {dialog === 'more' ? '提交补充调查' : '确认验收'}
          </button></footer>
      </form>
    </Modal>}
  </>
}

type ReportData = { events: Activity[]; output: string; evidence: string; available: boolean }

export function useReport(run?: RunSummary) {
  const [retry, setRetry] = useState(0)
  const [result, setResult] = useState<{ key: string; data?: ReportData }>()
  const id = run?.id
  const live = run?.status === 'running'
  const key = `${id}:${live}:${retry}`
  useEffect(() => {
    if (!id) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const data = await api(`/runs/${id}/report`)
        if (active) setResult({ key, data })
      } catch { if (active) setResult({ key }) }
      if (active && live) timer = setTimeout(load, 850)
    }
    void load()
    return () => { active = false; clearTimeout(timer) }
  }, [id, key, live])
  return {
    data: result?.key === key ? result.data : undefined,
    error: result?.key === key && !result.data,
    reload: () => setRetry(n => n + 1),
  }
}

function Report({ run, data, asked }: { run: RunSummary; data: ReportData; asked: boolean }) {
  const { events } = data
  const live = run.status === 'running'
  const report = <>
    <div className="section-title line"><FileText/>{asked ? '提问时的说明' : run.status === 'succeeded' ? '调查成果' : '阶段输出'}</div>
    <div className="report">{data.output ? <Markdown remarkPlugins={[remarkGfm]} skipHtml
      components={{ img: ({ alt }) => <span>{alt}</span>, a: ({ children }) => <span>{children}</span> }}>
      {data.output}
    </Markdown> : live ? '等待输出…' : '没有返回文本'}</div>
  </>
  const reads = new Set(events.filter(e => e.tool === 'read' && !e.failed && e.endedAt).map(e => e.path))
  return <>
    {!live && report}
    <div className="section-title line"><Pulse/>执行活动 <small>{events.length}</small>
      {!!reads.size && <small className="end">已读取 {reads.size} 个文件 · 展开核对原文</small>}
    </div>
    {!events.length ?
      <p className="quiet">{live ? run.sessionId ? '已启动 Pi 会话，等待模型响应…' : '正在准备私有会话…' : '没有工具调用记录'}</p> :
      <div className="timeline">{events.map(event => {
        const [label, Icon] = tools.get(event.tool) ?? [event.tool, Pulse]
        const failed = !!event.failed
        return <details key={event.id}>
          <summary><time>{time(event.startedAt).split(' ').pop()}</time><Icon/><span>{label}</span>
            <code className="cut" title={event.path}>{event.path}</code><small className={failed ? 'danger' : ''}>
              {failed ? '失败' : event.endedAt ? '完成' : live ? '执行中' : '未结束'}</small></summary>
          {event.detail && <p>{event.detail}</p>}
          {event.result && <pre>{event.result}</pre>}
        </details>
      })}</div>}
    {live && report}
    {data.evidence && <details><summary>旧版模拟证据</summary><pre>{data.evidence}</pre></details>}
    <details className="session"><summary>执行环境与私有会话</summary><dl>
      <dt>执行职责</dt><dd>{run.role || '旧版模拟调查'}</dd>
      <dt>目录</dt><dd>{run.cwd || '旧版样本'}</dd>
      <dt>开始</dt><dd>{time(run.startedAt)}</dd>
      {run.endedAt && <><dt>结束</dt><dd>{time(run.endedAt)}</dd></>}
      <dt>Run</dt><dd className="mono">{run.id}</dd><dt>Session</dt><dd>{data.available ? '私有文件已保存' : '会话文件暂不可用'}<br/>{run.sessionId}</dd>
    </dl></details>
  </>
}
