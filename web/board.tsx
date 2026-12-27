import { useRef, useState } from 'react'
import { ArrowUpRight, MessagesSquare } from 'lucide-react'
import type { BoardEntry, Task } from '../src/model.ts'
import { api } from './forms.tsx'
import './board.css'

const date = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false })
const labels = { note: '留言', decision: '决定', question: '请求决定' }
type Props = { task: Task; refresh: () => Promise<void>; select: (id: string) => void }

export function Board({ task, refresh, select }: Props) {
  const [kind, setKind] = useState('note')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = useRef('')
  async function submit() {
    setBusy(true); setError('')
    request.current ||= crypto.randomUUID()
    try {
      await api(`/tasks/${task.id}/board`, { text, requestId: request.current, kind })
      await refresh()
      setText(''); request.current = ''
    } catch (e) { setError(String(e)) }
    finally { setBusy(false) }
  }
  const waiting = task.board.filter(e => e.kind === 'question' && !e.continuationId && !task.acceptedAt)
  const history = task.board.filter(e => !waiting.includes(e)).reverse()
  return <section className="blackboard" aria-label="任务黑板">
    <h2 className="line"><MessagesSquare/>任务黑板 <small>{task.board.length} 条</small></h2>
    {waiting.map(entry => <Question key={entry.id} entry={entry} task={task} select={select} refresh={refresh}/>)}
    <form onSubmit={e => { e.preventDefault(); void submit() }} onChange={() => { request.current = '' }}>
      <textarea rows={2} aria-label="黑板内容" disabled={busy} value={text} onChange={e => setText(e.target.value)}
        placeholder="把发现、分歧或决定留给接手的人…"/>
      <div className="line">
        <select aria-label="发言类型" value={kind} disabled={busy} onChange={e => setKind(e.target.value)}>
          <option value="note">留言</option><option value="decision">决定</option>
        </select>
        <small>本任务共享，不唤醒成员</small>
        <button className="end outline" disabled={busy || !text.trim()}>{kind === 'note' ? '发布留言' : '记录决定'}</button>
      </div>
      {error && <div role="alert">{error}</div>}
    </form>
    {!!task.consultations.length && <div className="letters">{task.consultations.map(m =>
      <a key={m.id} href={'#mail/' + m.id}>{m.fromName} 向 {m.toName} 咨询 · {mailStatus[m.status]} <ArrowUpRight/></a>)}</div>}
    {!!history.length && <div className="posts">{history.map(entry => <div key={entry.id}>
      <div className="line"><strong>{entry.author}</strong><b>{labels[entry.kind]}</b><small>{date(entry.createdAt)}</small>
        {entry.runId && <button onClick={() => select(entry.runId!)}>原执行 <ArrowUpRight/></button>}</div>
      <p>{entry.text}</p>
      {entry.answer && <p className="answered">我 · {date(entry.answeredAt!)}　{entry.answer}</p>}
      {entry.continuationId && <button onClick={() => select(entry.continuationId!)}>查看答复后的执行 <ArrowUpRight/></button>}
    </div>)}</div>}
  </section>
}

export const mailStatus = {
  queued: '已投递', running: '正在回复', succeeded: '已回复', failed: '回复失败', stopped: '回复已停止', interrupted: '回复中断',
}

function Question({ entry, task, refresh, select }: Props & { entry: BoardEntry }) {
  const [text, write] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const source = task.runs.find(run => run.id === entry.runId)!
  async function answer(resume: boolean) {
    setBusy(true); setError('')
    try {
      const { id } = await api(`/board/${entry.id}/answer`, { text: entry.answer ?? text, resume })
      await refresh()
      if (id) select(id)
    } catch (e) { setError(String(e)) }
    finally { setBusy(false) }
  }
  return <div className="ask-owner">
    <strong>{entry.author} · {entry.answer ? '已收到答复，尚未继续' : '等你答复'}</strong>
    <p>{entry.text}</p>
    {entry.answer ? <p>你的答复　{entry.answer}</p> :
      <textarea disabled={busy} aria-label="答复内容" placeholder="明确范围、取舍或下一步" value={text} onChange={e => write(e.target.value)}/>}
    <small>继续会沿用 {source.provider} / {source.model} 和原授权{source.consultants.length ? `（可咨询 ${source.consultants.map(m => m.name).join('、')}）` : ''}，可能产生费用。</small>
    {error && <div role="alert">{error}</div>}
    <div className="line">
      {!entry.answer && <button className="outline" disabled={busy || !text.trim()} onClick={() => void answer(false)}>仅记录答复</button>}
      <button className="primary" disabled={busy || (!entry.answer && !text.trim())} onClick={() => void answer(true)}>
        {entry.answer ? '按答复继续' : '答复并继续'}</button>
    </div>
  </div>
}
