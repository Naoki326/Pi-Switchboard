import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Quote } from 'lucide-react'
import type { MailContext, MailSelection } from '../src/mail.ts'
import type { Desk } from '../src/model.ts'
import { Modal } from './forms.tsx'
import { deliveries } from './work.ts'
import { quoteText } from '../src/quote-text.ts'
import './project-quote.css'

type Props = { desk: Desk; insert: (context: MailContext) => void }
type Source = { label: string; text: string; taskId?: number; runId?: string; section: MailSelection['section'] }

const limit = 600

export function ProjectQuote({ desk, insert }: Props) {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="project-quote-trigger" aria-haspopup="dialog" title="引用工作、交付或项目文件"
      onClick={() => setOpen(true)}><Quote aria-hidden="true"/>引用</button>
    {open && createPortal(<Modal title="引用资料" close={() => setOpen(false)}>
      <Picker desk={desk} insert={context => { setOpen(false); insert(context) }}/>
    </Modal>, document.body)}
  </>
}

function Picker({ desk, insert }: Props) {
  const [reading] = useState(() => ({ ...document.querySelector<HTMLElement>('.work-results[data-reading-id]')?.dataset }))
  const [taskId, setTaskId] = useState(Number(reading.taskId) || undefined)
  const [part, setPart] = useState(reading.readingId || 'goal')
  const [local, setLocal] = useState(!desk.tasks.length)
  const task = desk.tasks.find(t => t.id === taskId)
  const versions = task ? deliveries(task) : []
  const run = versions.find(r => r.id === part)
  const title = `工作 #${taskId}`
  return <div className="project-quote" onPaste={e => e.stopPropagation()} onDrop={e => e.stopPropagation()}
    onDragOver={e => e.stopPropagation()} onDragLeave={e => e.stopPropagation()}>
    <div className="pq-row">
      <button type="button" aria-pressed={!local} onClick={() => setLocal(false)}>工作与交付</button>
      <button type="button" aria-pressed={local} onClick={() => setLocal(true)}>项目文件</button>
    </div>
    {local ? <LocalFile insert={insert}/> : <>
      <label>工作<select aria-label="工作" value={taskId ?? ''} onChange={e => { setTaskId(Number(e.target.value)); setPart('goal') }}>
        <option disabled value="">{desk.tasks.length ? '选择已有工作' : '暂无工作'}</option>
        {desk.tasks.map(t => <option key={t.id} value={t.id}>#{t.id} · {t.goal.slice(0, 80)}</option>)}
      </select></label>
      {task && <>
        <label>引用内容<select aria-label="引用内容" value={part} onChange={e => setPart(e.target.value)}>
          <option value="goal">工作目标</option>
          {task.criteria && <option value="criteria">验收标准</option>}
          {versions.map((r, i) => <option key={r.id} value={r.id}>
            第 {versions.length - i} 版交付{r.id === reading.readingId ? ' · 正在读' : ''} · {r.executor} · {r.id}
          </option>)}
        </select></label>
        {run ? <Report key={run.id} taskId={task.id} id={run.id} label={`${title} · 第 ${versions.length - versions.indexOf(run)} 版交付 · ${run.id}`} insert={insert}/>
          : part === 'goal' || part === 'criteria' ? <Excerpt key={`${task.id}:${part}`} insert={insert}
            source={{ taskId: task.id, section: 'requirements', label: `${title} · ${part === 'goal' ? '目标' : '验收标准'}`, text: task[part] }}/>
          : <small role="alert">这份交付已不可用，请重新选择。</small>}
      </>}
    </>}
  </div>
}

export function useReport(id: string) {
  const [report, setReport] = useState<{ output: string; evidence: string } | null>()
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function read() {
      try {
        const response = await fetch(`./api/runs/${encodeURIComponent(id)}/report`, { signal })
        const data = response.ok && await response.json()
        if (!signal.aborted) setReport(typeof data.output === 'string' ? data : null)
      } catch {
        if (!signal.aborted) setReport(null)
      }
    }
    void read()
    return () => controller.abort()
  }, [id])
  return report
}

function Report({ taskId, id, label, insert }: { taskId: number; id: string; label: string; insert: Props['insert'] }) {
  const report = useReport(id)
  if (report === undefined) return <small role="status">正在读取交付正文…</small>
  if (report === null) return <small role="alert">无法读取这份交付，请重新选择。</small>
  return <Excerpt source={{ label, taskId, runId: id, section: 'delivery', text: report.output }} insert={insert}/>
}

function LocalFile({ insert }: Pick<Props, 'insert'>) {
  const [file, setFile] = useState<File>()
  const [source, setSource] = useState<Source>()
  const [error, setError] = useState('')
  useEffect(() => {
    if (!file) return
    if (file.size > 1024 * 1024 || /^(?:\.env(?:\.|$)|\.npmrc$|id_(?:rsa|ed25519)$)|\.(?:pem|key|p12)$/i.test(file.name)) {
      setError('请选择不含密钥且不超过 1 MB 的文本文件。')
      return
    }
    let active = true
    file.arrayBuffer().then(bytes => {
      if (!active) return
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (text.includes('\0')) throw Error()
      const name = file.name.replace(/^.*[\\/]/s, '').replace(/[\r\n\u2028\u2029]/g, ' ')
      setSource({ label: `本机文件 · ${name.slice(0, 85).toWellFormed()}`, section: 'code', text })
    }).catch(() => { if (active) setError('无法读取，请选用 UTF-8 文本文件。') })
    return () => { active = false }
  }, [file])
  return <>
    <label>选择本机文本文件<input type="file" onChange={e => {
      setSource(undefined); setError(''); setFile(e.target.files?.[0])
    }}/></label>
    <small>只读本机所选文件，不读取服务器项目目录。限 UTF-8、1 MB。只加入文件名和摘录，请避开密钥。</small>
    {error && <small role="alert">{error}</small>}
    {source && <Excerpt source={source} insert={insert}/>}
  </>
}

function Excerpt({ source, insert }: { source: Source; insert: Props['insert'] }) {
  const lines = useMemo(() => {
    const starts = [0]
    for (const match of source.text.matchAll(/\r\n?|[\n\u2028\u2029]/g)) {
      const next = match.index + match[0].length
      if (next < source.text.length) starts.push(next)
    }
    return starts
  }, [source.text])
  const [start, setStart] = useState('1')
  const [end, setEnd] = useState(String(Math.min(8, lines.length)))
  const first = Number(start), last = Number(end)
  const valid = Number.isInteger(first) && Number.isInteger(last) && first >= 1 && first <= last && last <= lines.length && last - first < 40
  const selected = valid ? source.text.slice(lines[first - 1], lines[last]).replace(/(?:\r\n?|[\n\u2028\u2029])$/, '') : ''
  const excerpt = quoteText(selected, limit)
  const through = first + excerpt.split(/\r\n?|[\n\u2028\u2029]/).length - 1
  const label = `${source.label} · L${first}${through > first ? `-L${through}` : ''}${selected.length > limit ? ' · 已截断' : ''}`
  function add() {
    const selection = { section: source.section, sourceLabel: label.slice(0, 120).toWellFormed(), excerpt,
      start: source.runId ? lines[first - 1] : undefined }
    insert(source.taskId ? { taskId: source.taskId, runId: source.runId, selection } : { selection })
  }
  return <>
    <div className="pq-row">
      <label>起始行<input type="number" inputMode="numeric" min={1} max={lines.length} value={start} onChange={e => setStart(e.target.value)}/></label>
      <label>结束行<input type="number" inputMode="numeric" min={1} max={lines.length} value={end} onChange={e => setEnd(e.target.value)}/></label>
    </div>
    <small>共 {lines.length} 行，单次最多 40 行、{limit} 字。只加入下方预览。</small>
    {!valid ? <small role="alert">请填写范围内连续的 1 至 40 行。</small> : !excerpt.trim() ? <small role="status">所选行没有正文。</small>
      : <pre tabIndex={0} aria-label="引用预览">{label}{'\n'}{excerpt}</pre>}
    <button className="primary" type="button" disabled={!excerpt.trim()} onClick={add}>加入草稿</button>
  </>
}
