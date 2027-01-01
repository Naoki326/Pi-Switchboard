import { createElement, memo, useEffect, useMemo, useState, type ReactNode } from 'react'
import { ChevronRight, FileText, CircleAlert, Network } from 'lucide-react'
import Markdown, { type Components, type ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Activity, Revision, Run, RunSummary } from '../src/model.ts'
import { api } from './forms.tsx'
import { historyPreviewSize, time } from './work.ts'
import { MindMapView } from './MindMapView.tsx'
import { embeddedMap } from './mindmap.ts'
import { resultStyle } from './artifact.ts'
import { EmbeddedVisual } from './ArtifactVisual.tsx'
import { raster, reportPictures, ReportImage } from './ReportImages.tsx'
import { sourceOffsets } from './delivery-selection.ts'
import './history.css'

export const Formatted = memo(function Formatted({ text, runId, files, selectable }: { text: string; runId?: string; files?: string[]; selectable?: boolean }) {
  const pictures = useMemo(() => reportPictures(files), [files])
  const components = useMemo<Components>(() => ({
    ...Object.fromEntries(['h1','h2','h3','h4','h5','h6','p','tr','li'].map(tag => [tag,
      ({ node, ...props }: ExtraProps) => createElement(tag, { ...props, 'data-source-line': node?.position?.start.line }),
    ])),
    td: ({ node, children, ...props }) => <td {...props} className={typeof children === 'string' ? resultStyle(children) : undefined}>{children}</td>,
    img: ({ src, alt }) => {
      const path = typeof src === 'string' ? src : ''
      const file = pictures.file(path)
      if (runId && file) return <ReportImage key={runId + ':' + file} runId={runId} file={file} alt={alt ?? ''}/>
      return <span>{alt}{runId && path && !/^(?:[a-z]+:|\/)/i.test(path) && '（此版未附图：' + path + '）'}</span>
    },
    a: ({ children }) => <span>{children}</span>,
    pre: ({ node, children }) => {
      const code = node?.children[0]
      if (runId && code?.type === 'element' && String(code.properties.className) === 'language-artifact') {
        const source = code.children[0]
        if (source?.type === 'text') return <EmbeddedVisual text={source.value}/>
      }
      if (runId && code?.type === 'element' && String(code.properties.className) === 'language-mindmap') {
        const source = code.children[0]
        if (source?.type === 'text') return <EmbeddedTree text={source.value} runId={runId}/>
      }
      return <pre data-source-line={node?.position?.start.line}>{children}</pre>
    },
  }), [runId, pictures])
  return <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={selectable ? [sourceOffsets, pictures.plugin] : [pictures.plugin]} skipHtml components={components}>
      {text}
    </Markdown>
})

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

export type ReportData = Pick<Run, 'output' | 'evidence' | 'available'> & { events: Activity[]; changes?: Revision; hasArtifact?: boolean; reportDigest?: string }

export function useReport(run?: { id: string; status: string }) {
  const [retry, setRetry] = useState(0)
  const [result, setResult] = useState<{ key: string; data?: ReportData; error?: string }>()
  const id = run?.id
  const live = run?.status === 'running'
  const key = `${id}:${live}:${retry}`
  useEffect(() => {
    if (!id) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const data: ReportData = await api(`/runs/${encodeURIComponent(id!)}/report`)
        if (active) setResult({ key, data })
      } catch (error) { if (active) setResult({ key, error: error instanceof Error ? error.message : String(error) }) }
      if (active && live) timer = setTimeout(load, 850)
    }
    void load()
    return () => { active = false; clearTimeout(timer) }
  }, [id, key, live])
  return {
    data: result?.key === key ? result.data : undefined,
    error: result?.key === key && !result.data ? result.error || '请重新获取执行记录。' : undefined,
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

function failedActivity(event: Activity) {
  return !!event.failed || (event.exitCode != null && event.exitCode !== 0)
}

function ToolResult({ event, live }: { event: Activity; live: boolean }) {
  const [open, setOpen] = useState(false)
  const file = fileExcerpt(event)
  const failed = failedActivity(event)
  const status = failed ? '失败' : !event.endedAt ? live ? '执行中' : '未结束' : file?.range ?? '完成'
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>
      <ChevronRight className="delivery-arrow" aria-hidden="true"/>
      {failed ? <CircleAlert className="delivery-failure" aria-hidden="true"/> : file && <FileText aria-hidden="true"/>}
      <span>{tools.get(event.tool) ?? event.tool}</span>
      {event.tool === 'bash' ? <code>{event.detail}</code> : event.path && <code>{event.path}</code>}
      <small className={failed ? 'delivery-failure' : ''}>{event.exitCode != null ? `退出码 ${event.exitCode}` : status}{file?.truncated && ' · 已截断'}</small>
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

function CommandHistory({ commands, live }: { commands: Activity[]; live: boolean }) {
  const [all, showAll] = useState(false)
  const failed = commands.filter(failedActivity).length
  const pending = commands.filter(e => !e.endedAt && !failedActivity(e)).length
  // Activity arrives in execution order. Keep retries after the commands they replace.
  const recent = commands.slice(-historyPreviewSize)
  const earlierFailures = failed - recent.filter(failedActivity).length
  return <details className="command-history">
    <summary>命令记录<small>{commands.length} 条</small>
      {failed > 0 && <small className="delivery-failure">{failed} 条异常</small>}
      {pending > 0 && <small>{pending} 条{live ? '执行中' : '未结束'}</small>}
    </summary>
    {commands.length > historyPreviewSize && <button className="quiet" aria-expanded={all} onClick={() => showAll(!all)}>
      {all ? `只看最近 ${historyPreviewSize} 条` : `展开全部 ${commands.length} 条`}
      {!all && earlierFailures > 0 && <small className="delivery-failure">更早有 {earlierFailures} 条异常</small>}
    </button>}
    <div className="timeline">{(all ? commands : recent).map(event => <ToolResult key={event.id} event={event} live={live}/>)}</div>
  </details>
}

export function Evidence({ data, live }: { data: ReportData; live: boolean }) {
  const { events, output } = data
  const reads = events.filter(hasFileText)
  const commands = events.filter(e => e.tool === 'bash')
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
  const logCount = events.length - commands.length
  const row = (event: Activity) => <ToolResult key={event.id} event={event} live={live}/>
  return <div className="delivery-evidence">
    {commands.length > 0 && <CommandHistory commands={commands} live={live}/>}
    {(logCount > 0 || data.evidence) && <details className="art-log" open={live}>
      <summary>执行记录与依据{logCount > 0 && <small>{logCount} 项</small>}
        {failures.length > 0 && <small className="delivery-failure">{failures.length} 项异常</small>}
      </summary>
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
    </details>}
  </div>
}

export function Download({ text, name, children }: { text: string; name: string; children: ReactNode }) {
  const [url, set] = useState('')
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
    set(url)
    return () => URL.revokeObjectURL(url)
  }, [text])
  return <a href={url || undefined} download={name}>{children}</a>
}

function FileDiff({ file, diff, runId }: { file: string; runId: string; diff?: string }) {
  const [open, toggle] = useState(false)
  return <details onToggle={e => toggle(e.currentTarget.open)}>
    <summary><code>{file}</code></summary>
    {open && (raster.test(file) && !/^deleted file mode /m.test(diff ?? '') ? <div className="report"><ReportImage runId={runId} file={file} alt=""/></div> : diff ? <pre>{diff.split('\n').map((line, index) =>
      <span key={index} className={line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : line.startsWith('@@') ? 'hunk' : undefined}>{line}{'\n'}</span>
    )}</pre> : <p>无法对应到单文件差异，请核对完整补丁。</p>)}
  </details>
}

export function CodeChanges({ changes, compact, title, runId, onStart }: { runId: string; changes: Revision; compact: boolean; title: string; onStart?: () => void }) {
  const { base, tree, files, patch } = changes
  // snapshot() runs name-only and binary diff with the same --no-renames ordering.
  const diffs = useMemo(() => patch.split(/^(?=diff --git )/m), [patch])
  const limit = compact ? 5 : 12
  const rows = files.map((file, i) => <FileDiff key={file} file={file} runId={runId}
    diff={diffs.length === files.length && diffs[i]?.startsWith('diff --git ') ? diffs[i] : undefined}/>)
  return <div className="delivery-code">
    <div className="line">
      <h3>{title} · {files.length} 个文件</h3>
      {onStart && <button className="end" onClick={onStart}>从此版本新建工作</button>}
    </div>
    <small>初始源码 <code>{base.slice(0, 12)}</code> → 本版 <code>{tree.slice(0, 12)}</code></small>
    {files.length === 0 && <p>与初始源码相同。</p>}
    {rows.slice(0, limit)}
    {rows.length > limit && <details><summary>其余 {rows.length - limit} 个文件</summary>{rows.slice(limit)}</details>}
    {patch && <Download text={patch} name={tree + '.patch'}>下载完整补丁</Download>}
  </div>
}

export function Origin({ data, run }: { data: ReportData; run: RunSummary }) {
  return <details className="delivery-origin">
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
}
