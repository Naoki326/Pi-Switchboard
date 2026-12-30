import { useEffect, useState } from 'react'
import { ChevronRight, FileText, CircleAlert } from 'lucide-react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Activity, Run, RunSummary } from '../src/model.ts'
import { api } from './forms.tsx'
import { time } from './work.ts'
import './history.css'

export function Formatted({ text }: { text: string }) {
  return <Markdown remarkPlugins={[remarkGfm]} skipHtml
      components={{ img: ({ alt }) => <span>{alt}</span>, a: ({ children }) => <span>{children}</span> }}>
      {text}
    </Markdown>
}

export type ReportData = Pick<Run, 'output' | 'evidence' | 'available'> & { events: Activity[] }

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
        const data: ReportData = await api(`/runs/${id}/report`)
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

const collaboration = new Map([
  ['dispatch_team', '安排分工'], ['request_review', '邀请复核'], ['consult', '定向咨询'], ['post_board', '发布发现'], ['read_board', '查看黑板'], ['ask_human', '请求决定'],
])
const tools = new Map([
  ...collaboration, ['ls', '列出目录'], ['read', '读取文件'], ['grep', '搜索文本'], ['note', '阶段说明'],
])

function hasFileText(event: Activity) {
  return event.tool === 'read' && event.endedAt && !event.failed && event.result !== '没有可读行'
}

function fileExcerpt(event: Activity) {
  if (!hasFileText(event)) return
  const lines = event.result.split('\n')
  const truncated = event.result.endsWith('\n[结果已截断]')
  if (truncated) lines.pop()
  const first = event.detail ? Number(event.detail.match(/^第 (\d+) 行起/)?.[1]) : 1
  const last = first + lines.length - 1
  const range = !first ? '行号未知' : last === first ? `第 ${first} 行` : `第 ${first} 至 ${last} 行`
  return { lines, first, range, truncated }
}

function ToolResult({ event, live }: { event: Activity; live: boolean }) {
  const [open, setOpen] = useState(false)
  const file = fileExcerpt(event)
  const status = event.failed ? '失败' : !event.endedAt ? live ? '执行中' : '未结束' : file?.range ?? '完成'
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>
      <ChevronRight className="delivery-arrow" aria-hidden="true"/>
      {event.failed ? <CircleAlert className="delivery-failure" aria-hidden="true"/> : file && <FileText aria-hidden="true"/>}
      <span>{tools.get(event.tool) ?? event.tool}</span>
      {event.path && <code>{event.path}</code>}
      <small className={event.failed ? 'delivery-failure' : ''}>{status}{file?.truncated && ' · 已截断'}</small>
    </summary>
    {open && <div className="delivery-result">
      {event.detail && <p>{event.detail}</p>}
      {file ? <pre>{file.lines.map((line, i) => <span key={i} data-line={file.first ? file.first + i : undefined}>
        {line}{i < file.lines.length - 1 && '\n'}
      </span>)}{file.truncated && '\n[结果已截断]'}</pre> :
        event.result && <pre>{event.tool === 'consult' && !event.failed ? '已收回信，原文保留在信箱' : event.result}</pre>}
      <small>开始于 {time(event.startedAt)}{event.endedAt && ` · 结束于 ${time(event.endedAt)}`}</small>
    </div>}
  </details>
}

function Evidence({ data, live }: { data: ReportData; live: boolean }) {
  const { events, output } = data
  const reads = events.filter(hasFileText)
  const featured = reads.find(e => output.includes(e.path)) ?? reads[0]
  const failures: Activity[] = []
  const progress: Activity[] = []
  const exchanges: Activity[] = []
  for (const event of events) {
    if (event === featured) continue
    if (event.failed) failures.push(event)
    else if (collaboration.has(event.tool)) exchanges.push(event)
    else progress.push(event)
  }
  const row = (event: Activity) => <ToolResult key={event.id} event={event} live={live}/>
  return <div className="delivery-evidence">
    <h3>核对依据</h3>
    {(featured || failures.length > 0) && <div className="timeline">
      {featured && row(featured)}
      {failures.map(row)}
    </div>}
    {progress.length > 0 && <details>
      <summary>调查过程{reads.length > 1 && ` · 另有 ${reads.length - 1} 次文件读取`}<small>{progress.length} 项</small></summary>
      <div className="timeline">{progress.map(row)}</div>
    </details>}
    {exchanges.length > 0 && <details>
      <summary>黑板与咨询<small>{exchanges.length} 项</small></summary>
      <div className="timeline">{exchanges.map(row)}</div>
    </details>}
    {data.evidence && <details><summary>旧版模拟证据</summary><pre>{data.evidence}</pre></details>}
  </div>
}

export function Report({ run, data, asked }: { run: RunSummary; data: ReportData; asked: boolean }) {
  const live = run.status === 'running'
  const title = asked ? '提问时的说明' : run.status !== 'succeeded' || run.nextStep ? '阶段说明' : run.assignment ? '调查回报' : run.parentRunId ? '复核意见' : '调查成果'
  const text = data.output || (run.status !== 'succeeded' && data.events.findLast(e => e.tool === 'note')?.result)
  return <section className="delivery" key={run.id}>
    <h3>{title}</h3>
    <div className="report">{text ? <Formatted text={text}/> : <p className="delivery-empty">{live ? `${run.executor} 正在调查，尚未发回说明。` : '本次没有返回文字说明。'}</p>}</div>
    {(data.events.length > 0 || data.evidence) && <Evidence data={data} live={live}/>}
    <details className="delivery-origin">
      <summary>执行环境与私有会话</summary>
      <dl>
        <dt>执行者</dt><dd>{run.executor}</dd>
        <dt>执行职责</dt><dd>{run.role || '旧版模拟调查'}</dd>
        {run.model && <><dt>模型</dt><dd>{run.provider} / {run.model}</dd></>}
        <dt>目录</dt><dd>{run.cwd || (run.agentId ? '独立工作 · 无文件访问' : '旧版样本')}</dd>
        <dt>开始</dt><dd>{time(run.startedAt)}</dd>
        {run.endedAt && <><dt>结束</dt><dd>{time(run.endedAt)}</dd></>}
        <dt>Run</dt><dd>{run.id}</dd>
        <dt>Session</dt><dd>{data.available ? '私有文件已保存' : '会话文件暂不可用'}<br/>{run.sessionId}</dd>
      </dl>
    </details>
  </section>
}
