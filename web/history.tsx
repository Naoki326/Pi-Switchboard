import { useEffect, useRef, useState } from 'react'
import { Activity as Pulse, BookOpen, Clock3, FileText, FolderOpen, LoaderCircle, MessageSquareText, Search, Send, Square, UserPlus } from 'lucide-react'
import type { Activity, Agent, Run, Task } from '../src/model.ts'
import { api } from './forms.tsx'
import './history.css'

export const time = (date: string) => new Date(date).toLocaleString('zh-CN', { hour12: false })
export const states = { running: '执行中', succeeded: '执行成功', failed: '执行失败', stopped: '已停止', interrupted: '已中断' }
const tools = { ls: ['列出目录', FolderOpen], read: ['读取文件', BookOpen], grep: ['搜索文本', Search], note: ['阶段说明', MessageSquareText] } as const

export function elapsed(run: Run) {
  const seconds = Math.max(0, Math.floor(((run.endedAt ? Date.parse(run.endedAt) : Date.now()) - Date.parse(run.startedAt)) / 1000))
  return seconds < 60 ? seconds + ' 秒' : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
}

type Props = {
  task: Task
  agents: Agent[]
  newAgent: () => void
  refresh: () => Promise<void>
}

export function History({ task, agents, newAgent, refresh }: Props) {
  const { runs } = task
  const [selected, select] = useState('')
  const run = runs.find(r => r.id === selected) ?? runs.find(r => r.status === 'running') ?? runs[0]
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
    void submit(`/tasks/${task.id}/runs`, { requestId: request.current, agentId: executor }, id => {
      request.current = ''; select(id)
    })
  }
  return <>
    {!task.acceptedAt && task.projectId && !runs.some(r => r.status === 'running') && <div className="dispatch">
      {agents.length ? <>
        <div className="line"><label className="flex">执行者<select value={executor ?? ''} onChange={e => { choose(Number(e.target.value)); request.current = '' }}>
          <option disabled value="">选择一位 Agent</option>
          {agents.map(a => <option key={a.id} value={a.id}>{a.name} · {a.provider} / {a.model}</option>)}
        </select></label>
        <button className="primary" disabled={!agent || busy} onClick={dispatch}><Send/>{run ? '再次委派' : '委派调查'}</button></div>
        {agent && <p>{agent.role}</p>}
        <small>只读调查。任务内容与工具结果将发送给所选模型，可能产生费用。</small>
      </> : <><h3>还没有执行者</h3><p>先为调查指定一位有职责和模型的 Agent。</p>
        <button onClick={newAgent} className="outline"><UserPlus/>添加 Agent</button></>}
    </div>}
    {error && <div role="alert">{error}</div>}
    {run && <section className="history">
      <div className="line runhead">
        <h2>执行记录</h2>
        <select aria-label="切换执行记录" value={run.id} onChange={e => select(e.target.value)}>
          {runs.map((r, i) => <option key={r.id} value={r.id}>第 {runs.length - i} 次{r.question ? '补充' : '调查'} · {r.executor} · {states[r.status]}</option>)}
        </select>
        {run.status === 'running' && <button className="danger outline end" disabled={busy || stopping === run.id} onClick={() => {
          void submit(`/runs/${run.id}/stop`, {}, () => stop(run.id))
        }}><Square/>{stopping === run.id ? '正在中止…' : '中止本次执行'}</button>}
      </div>
      <div className="line facts">
        <span className={'pill ' + run.status}>{run.status === 'running' && <LoaderCircle className="spin"/>}{states[run.status]}</span>
        <strong title={run.role ?? ''}>{run.executor}</strong>
        {run.model ? <code>{run.provider} / {run.model}</code> : '旧版模拟样本'}
        <span><Clock3/> {run.status === 'interrupted' ? '重启时确认中断' : elapsed(run)}</span>
      </div>
      {run.error && <div role="alert">{run.error}</div>}
      {run.status === 'interrupted' && <p className="notice">服务退出，调查已中断。已有记录保留，未自动重试。</p>}
      {run.question && <p className="notice">补充要求　{run.question}</p>}
      <Report key={run.id} run={run}/>
    </section>}
  </>
}

function Report({ run }: { run: Run }) {
  const [events, setEvents] = useState<Activity[]>()
  const [error, setError] = useState(false)
  const live = run.status === 'running'
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const data = await api(`/runs/${run.id}/activity`)
        if (active) { setEvents(data); setError(false) }
      } catch { if (active) setError(true) }
      if (active && live) timer = setTimeout(load, 850)
    }
    void load()
    return () => { active = false; clearTimeout(timer) }
  }, [run.id, live])
  return <>
    <div className="section-title line"><Pulse/>执行活动 <small>{events?.length}</small></div>
    {error ? <div role="alert">无法读取本次执行活动</div> : !events ? <small>载入中…</small> : !events.length ?
      <p className="quiet">{live ? run.sessionId ? '已启动 Pi 会话，等待模型响应…' : '正在准备私有会话…' : '没有工具调用记录'}</p> :
      <div className="timeline">{events.map(event => {
        const [label, Icon] = tools[event.tool]
        const failed = !!event.failed
        return <details key={event.id}>
          <summary><time>{time(event.startedAt).split(' ').pop()}</time><Icon/><span>{label}</span>
            <code className="cut" title={event.path}>{event.path}</code><small className={failed ? 'danger' : ''}>
              {failed ? '失败' : event.endedAt ? '完成' : live ? '执行中' : '未结束'}</small></summary>
          {event.detail && <p>{event.detail}</p>}
          {event.result && <pre>{event.result}</pre>}
        </details>
      })}</div>}
    <div className="section-title line"><FileText/>{run.status === 'succeeded' ? '调查成果' : '阶段输出'}</div>
    <div className="report">{run.output || (live ? '等待输出…' : '没有返回文本')}</div>
    {run.evidence && <details><summary>旧版模拟证据</summary><pre>{run.evidence}</pre></details>}
    <details className="session"><summary>执行环境与私有会话</summary><dl>
      <dt>执行职责</dt><dd>{run.role || '旧版模拟调查'}</dd>
      <dt>目录</dt><dd>{run.cwd || '旧版样本'}</dd>
      <dt>开始</dt><dd>{time(run.startedAt)}</dd>
      {run.endedAt && <><dt>结束</dt><dd>{time(run.endedAt)}</dd></>}
      <dt>Run</dt><dd className="mono">{run.id}</dd><dt>Session</dt><dd>{run.available ? '私有文件已保存' : '会话文件暂不可用'}<br/>{run.sessionId}</dd>
    </dl></details>
  </>
}
