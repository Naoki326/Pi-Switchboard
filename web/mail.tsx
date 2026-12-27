import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowUpRight, Inbox, MailPlus, Quote, Reply, Send, Square } from 'lucide-react'
import type { Desk } from '../src/model.ts'
import type { Mail } from '../src/mail.ts'
import { api, Modal } from './forms.tsx'
import { time } from './history.tsx'
import './mail.css'

const states = {
  queued: '已投递，待唤醒', running: '正在回复', succeeded: '已回复', failed: '回复失败',
  stopped: '已停止', interrupted: '已中断',
}

type Editor = { kind: 'compose'; prior?: Mail } | { kind: 'excerpt'; mail: Mail }

export function Mailbox({ desk, initialId }: { desk: Desk; initialId?: number }) {
  const [letters, setLetters] = useState<Mail[]>([])
  const [chosen, select] = useState(initialId)
  const [recipient, filter] = useState('')
  const [editor, edit] = useState<Editor>()
  const [error, setError] = useState('')
  const [offline, setOffline] = useState(false)
  const [posted, setPosted] = useState<number>()
  const [revision, refresh] = useState(0)
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      let pending = false
      try {
        const list: Mail[] = await api('/mail')
        if (!active) return
        setLetters(list)
        setOffline(false)
        pending = list.some(m => m.status === 'running')
      } catch { if (active) setOffline(true) }
      if (active) timer = setTimeout(load, pending ? 750 : 4000)
    }
    void load()
    return () => { active = false; clearTimeout(timer) }
  }, [revision])
  const list = letters.filter(m => !recipient || m.agentId === Number(recipient))
  const current = chosen ? list.find(m => m.id === chosen) : list[0]
  const task = desk.tasks.find(t => t.id === current?.taskId)
  const prior = list.find(m => m.id === current?.replyTo)
  const replies = list.filter(m => m.replyTo === current?.id)
  function open(id?: number) {
    select(id); setError(''); setPosted(undefined)
  }
  async function act(id: number, action: 'wake' | 'stop') {
    open(id)
    try {
      await api(`/mail/${id}/${action}`, {})
      refresh(n => n + 1)
    } catch (e) { setError(String(e)) }
  }
  const compose = <button className="primary" onClick={() => edit({ kind: 'compose' })}><MailPlus/>写邮件</button>
  return <>
    {offline && <div role="alert">信箱未同步，正在重连。</div>}
    <div className={'mailbox' + (chosen && current ? ' mail-open' : '')}>
      <section className="mail-list" aria-label="邮件列表">
        <div className="line"><h2 className="flex">信箱</h2>{desk.agents.length > 0 && compose}</div>
        <select aria-label="按收件人筛选" value={recipient} onChange={e => { filter(e.target.value); open() }}>
          <option value="">全部收件人</option>
          {desk.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
        {!list.length && <div className="empty"><Inbox/>{desk.agents.length ? '还没有邮件' : <a href="#agents">先添加成员 <ArrowUpRight/></a>}</div>}
        {list.map(m => <button className="mail-row" aria-current={current?.id === m.id} key={m.id} onClick={() => open(m.id)}>
          <span className="line"><strong className="cut flex">{m.fromName} 发给 {m.toName}</strong>
            <small className={m.status}>{states[m.status]}</small></span>
          <span className="cut">{m.question}</span>
          <small>{m.taskId ? `任务 #${m.taskId} 咨询` : m.replyTo ? '独立追问' : '独立邮件'} · {time(m.createdAt)}</small>
        </button>)}
      </section>
      {current ? <article key={current.id} className="mail-detail">
        <div className="line mail-heading">
          <button className="mail-back" onClick={() => open()}><ArrowLeft/>信箱</button>
          {current.taskId ? <a href={`#${task?.archivedAt ? 'archive' : 'desk'}/${current.taskId}/${current.runId}`}>
            任务咨询 #{current.taskId} · {task?.goal} <ArrowUpRight/></a> : <small>独立邮件 · 不读取项目</small>}
          <span className={'end pill ' + current.status} role="status">{states[current.status]}</span>
        </div>
        <h1>{current.fromName} 发给 {current.toName}</h1>
        <small>{time(current.createdAt)}　·　{current.provider} / {current.model}</small>
        {prior && <button className="mail-parent" onClick={() => open(prior.id)}><ArrowLeft/>原问题 <span className="cut">{prior.question}</span></button>}
        <p className="mail-text mail-question">{current.question}</p>
        {current.status === 'queued' && <div className="mail-actions">
          <small>收件人尚未启动。唤醒会将本次问题{prior && '和原咨询的问答'}发送给上述模型，可能产生费用。</small>
          <button className="primary" onClick={() => void act(current.id, 'wake')}><Send/>唤醒并请求回复</button>
        </div>}
        {current.status === 'running' && <button className="outline" onClick={() => void act(current.id, 'stop')}><Square/>停止回复</button>}
        {current.error && <div role="alert">{current.error}</div>}
        {error && <div role="alert">{error}</div>}
        {current.answer && <>
          <h2>{current.toName} 的回复</h2>
          <p className="mail-text">{current.answer}</p>
          <div className="line mail-actions">
            {!current.taskId && <button className="outline" onClick={() => edit({ kind: 'compose', prior: current })}><Reply/>追问</button>}
            <button className="outline" onClick={() => { open(current.id); edit({ kind: 'excerpt', mail: current }) }}><Quote/>摘录到任务</button>
          </div>
          {posted && <a role="status" href={`#${desk.tasks.find(t => t.id === posted)?.archivedAt ? 'archive' : 'desk'}/${posted}`}>
            已写入任务 #{posted} 的黑板 <ArrowUpRight/></a>}
        </>}
        {replies.map(m => <button key={m.id} className="mail-parent" onClick={() => open(m.id)}><Reply/>后续追问 <span className="cut">{m.question}</span></button>)}
      </article> : <div className="empty mail-placeholder"><Inbox/><h2>无需建任务就能问成员</h2><p>投递只收信。明确唤醒后，成员才会回复。</p></div>}
    </div>
    {editor && <MailEditor desk={desk} editor={editor} recipient={recipient} close={() => edit(undefined)}
      delivered={mail => { filter(''); open(mail.id); edit(undefined); refresh(n => n + 1) }}
      shared={id => { setPosted(id); edit(undefined) }}/>}
  </>
}

function MailEditor({ desk, editor, recipient, close, delivered, shared }: {
  desk: Desk; editor: Editor; recipient: string; close: () => void
  delivered: (mail: Mail) => void; shared: (id: number) => void
}) {
  const [text, write] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = useRef('')
  const prior = editor.kind === 'compose' ? editor.prior : undefined
  const agent = desk.agents.find(a => a.id === prior?.agentId)
  const title = editor.kind === 'excerpt' ? '摘录到任务' : prior ? '追问 ' + agent?.name : '写邮件'
  async function submit(data: FormData, wake: boolean) {
    setBusy(true); setError('')
    request.current ||= crypto.randomUUID()
    try {
      if (editor.kind === 'excerpt') {
        const taskId = Number(data.get('taskId'))
        await api(`/tasks/${taskId}/board`, { kind: 'note', text: text.trim(), requestId: request.current })
        shared(taskId)
      } else {
        const mail: Mail = await api('/mail', { question: text, agentId: Number(data.get('agentId')),
          replyTo: editor.prior?.id, requestId: request.current })
        if (wake) await api(`/mail/${mail.id}/wake`, {})
        delivered(mail)
      }
    } catch (e) { setError(String(e)) }
    finally { setBusy(false) }
  }
  return <Modal title={title} close={close}>
    <form className="mail-editor" onChange={() => { request.current = '' }} onSubmit={e => {
      e.preventDefault()
      void submit(new FormData(e.currentTarget), (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'wake')
    }}>
      {editor.kind === 'excerpt' ? <>
        <label>在回复中选取原文<textarea rows={6} readOnly value={editor.mail.answer ?? ''} onSelect={e => {
          const { value, selectionStart, selectionEnd } = e.currentTarget
          if (selectionStart !== selectionEnd) { write(value.slice(selectionStart, selectionEnd)); request.current = '' }
        }}/></label>
        <label>要公开的结论<textarea required rows={3} value={text} onChange={e => write(e.target.value)} placeholder="选取原文或输入结论"/></label>
        <label>目标任务<select name="taskId" required defaultValue=""><option value="" disabled>请选择任务</option>
          {desk.tasks.map(t => <option key={t.id} value={t.id}>#{t.id} {t.goal}{t.archivedAt ? '（已归档）' : ''}</option>)}
        </select></label>
        <small>{desk.tasks.length ? '只把上面的结论写入任务黑板，不附带原信。' : '请先新建任务。'}</small>
      </> : <>
        {prior ? <><input type="hidden" name="agentId" value={prior.agentId}/>
          <p className="notice">原问题：{prior.question}</p><small>收件人：{agent?.name} · {agent?.provider} / {agent?.model}</small></> :
          <label>收件人<select name="agentId" required defaultValue={recipient}>
            <option value="" disabled>请选择成员</option>
            {desk.agents.map(a => <option key={a.id} value={a.id}>{a.name} · {a.provider} / {a.model}</option>)}
          </select></label>}
        <label>{prior ? '追问内容' : '问题'}<textarea rows={5} required value={text} onChange={e => write(e.target.value)}/></label>
        <small>仅投递不会调用模型。唤醒会发送本次问题{prior && '和这次咨询的历史问答'}，可能产生费用。收件人不能读取项目。</small>
      </>}
      {error && <div role="alert">{error}</div>}
      <footer>
        <button type="button" onClick={close}>取消</button>
        {editor.kind === 'compose' && <button disabled={busy || !text.trim()}>仅投递</button>}
        <button className="primary" value="wake" disabled={busy || !text.trim()}>{editor.kind === 'compose' ? '投递并唤醒' : '写入黑板'}</button>
      </footer>
    </form>
  </Modal>
}
