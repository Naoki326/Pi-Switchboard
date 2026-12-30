import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, FileText, CircleAlert, Network } from 'lucide-react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Activity, Revision, Run, RunSummary } from '../src/model.ts'
import { api } from './forms.tsx'
import { time } from './work.ts'
import { MindMapView } from './MindMapView.tsx'
import { embeddedMap, reportMap, type Topic } from './mindmap.ts'
import { raster, reportPictures, ReportImage } from './ReportImages.tsx'
import './history.css'

export function Formatted({ text, runId, files }: { text: string; runId?: string; files?: string[] }) {
  const pictures = useMemo(() => reportPictures(files), [files])
  const components = useMemo<Components>(() => ({
    img: ({ src, alt }) => {
      const path = typeof src === 'string' ? src : ''
      const file = pictures.file(path)
      if (runId && file) return <ReportImage key={runId + ':' + file} runId={runId} file={file} alt={alt ?? ''}/>
      return <span>{alt}{runId && path && !/^(?:[a-z]+:|\/)/i.test(path) && '（此版未附图：' + path + '）'}</span>
    },
    a: ({ children }) => <span>{children}</span>,
    pre: ({ node, children }) => {
      const code = node?.children[0]
      if (runId && code?.type === 'element' && String(code.properties.className) === 'language-mindmap') {
        const source = code.children[0]
        if (source?.type === 'text') return <EmbeddedTree text={source.value} runId={runId}/>
      }
      return <pre>{children}</pre>
    },
  }), [runId, pictures])
  return <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[pictures.plugin]} skipHtml components={components}>
      {text}
    </Markdown>
}

function EmbeddedTree({ text, runId }: { text: string; runId: string }) {
  const tree = useMemo(() => embeddedMap(text, '思维导图'), [text])
  const [full, show] = useState(false)
  if (!tree) return <pre><code>{text}</code></pre>
  return <div className="mm-embedded">
    <button onClick={() => show(true)}><Network/>全屏思维导图</button>
    <MindMapView root={tree} runId={runId}/>
    {full && <MindMapView root={tree} runId={runId} close={() => show(false)}/>}
    <details><summary>查看脑图原文</summary><pre><code>{text}</code></pre></details>
  </div>
}

export type ReportData = Pick<Run, 'output' | 'evidence' | 'available'> & { events: Activity[]; changes?: Revision }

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
  ...collaboration, ['load_skill', '加载技能'], ['mcp_list', '发现外部工具'], ['mcp_call', '调用外部工具'], ['bash', '命令'], ['edit', '编辑文件'], ['write', '写入文件'], ['ls', '列出目录'], ['read', '读取文件'], ['grep', '搜索文本'], ['note', '阶段说明'],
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
      {event.tool === 'bash' ? <code>{event.detail}</code> : event.path && <code>{event.path}</code>}
      <small className={event.failed ? 'delivery-failure' : ''}>{event.exitCode != null ? `退出码 ${event.exitCode}` : status}{file?.truncated && ' · 已截断'}</small>
    </summary>
    {open && <div className="delivery-result">
      {event.detail && event.tool !== 'bash' && <p>{event.detail}</p>}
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
    if (event === featured || event.tool === 'bash') continue
    if (event.failed) failures.push(event)
    else if (collaboration.has(event.tool)) exchanges.push(event)
    else progress.push(event)
  }
  const row = (event: Activity) => <ToolResult key={event.id} event={event} live={live}/>
  return <div className="delivery-evidence">
    <h3>核对依据</h3>
    <div className="timeline">{events.filter(e => e.tool === 'bash').map(row)}</div>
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

function FileChange({ runId, file, diff }: { runId: string; file: string; diff: string }) {
  const [open, setOpen] = useState(false)
  const image = raster.test(file) && !/^deleted file mode /m.test(diff)
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary><code>{file}</code></summary>
    {open && (image ? <div className="report"><ReportImage runId={runId} file={file} alt=""/></div> :
      <pre>{diff.split('\n').map((line, index) =>
        <span key={index} className={line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : undefined}>{line}{'\n'}</span>
      )}</pre>)}
  </details>
}

function CodeChanges({ changes, runId }: { changes: Revision; runId: string }) {
  const { base, tree, files, patch } = changes
  const diffs = patch.split(/^(?=diff --git )/m)
  return <div className="delivery-code">
    <h3>代码变更 · {files.length} 个文件</h3>
    <small>初始源码 <code>{base.slice(0, 12)}</code> · 本版 <code>{tree.slice(0, 12)}</code></small>
    {files.length === 0 && <p>与初始源码相同。</p>}
    {files.map((file, i) => <FileChange key={file} file={file} diff={diffs[i]} runId={runId}/>)}
    {files.length > 0 && <a download={tree + '.patch'} href={'data:text/plain;charset=utf-8,' + encodeURIComponent(patch)}>下载完整补丁</a>}
  </div>
}

export function Report({ run, data, asked }: { run: RunSummary; data: ReportData; asked: boolean }) {
  const content = useRef<HTMLDivElement>(null)
  const [map, show] = useState<Topic>()
  const live = run.status === 'running'
  const title = asked ? '提问时的说明' : run.status !== 'succeeded' || run.nextStep ? '阶段说明' : run.assignment ? '调查回报' : run.parentRunId ? '复核意见' : run.revision && run.access === 'develop' ? '开发成果' : run.access === 'inspect' ? '代码复核' : '调查成果'
  const text = data.output || (run.status !== 'succeeded' && data.events.findLast(e => e.tool === 'note')?.result)
  const subject = run.executor + ' · ' + title
  const tree = useMemo(() => !live && text ? embeddedMap(text, subject) : undefined, [live, text, subject])
  return <section className="delivery" key={run.id}>
    <div className="mm-entry">
      <h3>{title}</h3>
      {!live && text && text.trim() && <button onClick={() => show(tree ?? reportMap(content.current!, text, subject))}>
        <Network/>{tree ? '全屏思维导图' : '思维导图'}
      </button>}
    </div>
    {map && <MindMapView root={map} runId={run.id} close={() => show(undefined)}/>}
    {tree && text ? <>
      <MindMapView root={tree} runId={run.id}/>
      <details><summary>查看原文</summary><pre>{text}</pre></details>
    </> : <div className="report" ref={content}>{text ? <Formatted text={text} runId={live ? undefined : run.id} files={data.changes?.files}/> : <p className="delivery-empty">{live ? `${run.executor} 正在调查，尚未发回说明。` : '本次没有返回文字说明。'}</p>}</div>}
    {data.changes && <CodeChanges changes={data.changes} runId={run.id}/>}
    {run.revision && run.access === 'develop' && !live && !data.events.some(e => e.tool === 'bash') && <p>本次没有命令记录。</p>}
    {(data.events.length > 0 || data.evidence) && <Evidence data={data} live={live}/>}
    <details className="delivery-origin">
      <summary>执行环境与私有会话</summary>
      <dl>
        <dt>执行者</dt><dd>{run.executor}</dd>
        <dt>执行职责</dt><dd>{run.role || '旧版模拟调查'}</dd>
        {run.presetName && <><dt>执行预设</dt><dd>{run.presetName}</dd></>}
        {run.model && <><dt>模型</dt><dd>{run.provider} / {run.model}</dd></>}
        {run.revision && <><dt>代码版本</dt><dd>{run.revision}</dd></>}
        <dt>{run.access ? '来源项目' : '目录'}</dt><dd>{run.cwd || (run.agentId ? '独立工作 · 无文件访问' : '旧版样本')}</dd>
        <dt>开始</dt><dd>{time(run.startedAt)}</dd>
        {run.endedAt && <><dt>结束</dt><dd>{time(run.endedAt)}</dd></>}
        <dt>Run</dt><dd>{run.id}</dd>
        <dt>Session</dt><dd>{data.available ? '私有文件已保存' : '会话文件暂不可用'}<br/>{run.sessionId}</dd>
      </dl>
    </details>
  </section>
}
