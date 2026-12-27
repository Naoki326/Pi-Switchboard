import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowUpRight, Inbox, MailPlus, Quote, Reply, Send, Square } from 'lucide-react'
import type { Mail } from '../src/mail.ts'
import type { Desk } from '../src/model.ts'
import { api, Modal } from './forms.tsx'
import { summarize, taskLink, time } from './work.ts'
import './mail.css'

type Props = { desk: Desk; refresh: () => Promise<void> }
const states = {
  queued: '已投递，待唤醒', running: '正在回复', succeeded: '已回复', failed: '回复失败',
  stopped: '已停止', interrupted: '已中断',
}

function useMail() {
  const [letters, setLetters] = useState<Mail[]>()
  const [offline, setOffline] = useState(false)
  const [revision, revise] = useState(0)
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      let running = false
      try {
        const list: Mail[] = await api('/mail')
        if (!active) return
        setLetters(list)
        setOffline(false)
        running = list.some(m => m.status === 'running')
      } catch { if (active) setOffline(true) }
      if (active) timer = setTimeout(load, running ? 750 : 4000)
    }
    void load()
    return () => { active = false; clearTimeout(timer) }
  }, [revision])
  return { letters, offline, reload: () => revise(n => n + 1) }
}

// /mail 按新到旧返回。先让追问归入原信，再按最近一次往来排列对话。
function conversations(letters: Mail[]) {
  const byId = new Map<number, Mail[]>()
  for (const mail of letters.toReversed()) {
    const thread: Mail[] = mail.replyTo === null ? [] : byId.get(mail.replyTo)!
    thread.push(mail)
    byId.set(mail.id, thread)
  }
  return [...new Set(letters.map(m => byId.get(m.id)!))]
}

export function Mailbox({ desk, refresh, initialId, composeFor }: Props & { initialId?: number; composeFor?: number }) {
  const { letters, offline, reload } = useMail()
  const [recipient, filter] = useState('')
  const [writing, write] = useState(false)
  const selected = letters?.find(m => m.id === initialId)
  const address = selected && recipient && selected.agentId !== Number(recipient) ? '' : recipient
  const threads = conversations(letters ?? []).filter(([m]) => !address || m.agentId === Number(address))
  const current = initialId !== undefined ? selected : composeFor === undefined ? threads[0]?.at(-1) : undefined
  const thread = threads.find(items => items.some(m => m.id === current?.id))
  function delivered(mail: Mail) {
    write(false)
    filter('')
    location.hash = `mail/${mail.id}`
    reload()
  }
  return <div className="mail-page">
    <header className="line">
      <h1 className="flex">信箱</h1>
      {!!desk.agents.length && <button className="primary" onClick={() => write(true)}><MailPlus/>写邮件</button>}
    </header>
    <p>这里是定向往来。只有你选择摘录的内容才会写入任务黑板。</p>
    {offline && <div role="alert">信箱未同步，正在重连。</div>}
    <div className={'mailbox' + (initialId !== undefined ? ' mail-open' : '')}>
      <section className="panel mail-list" aria-label="邮件列表">
        <select aria-label="按收件人筛选" value={address} onChange={e => { filter(e.target.value); location.hash = 'mail' }}>
          <option value="">全部收件人</option>
          {desk.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
        {threads.map(thread => {
          const first = thread[0], last = thread.at(-1)!
          return <a key={first.id} className="mail-row" href={`#mail/${last.id}`} aria-current={thread.some(m => m.id === current?.id)}>
            <span className="line"><strong className="cut flex">{first.fromName} 发给 {last.toName}</strong>
              <small data-state={last.status}>{states[last.status]}</small></span>
            <span className="mail-subject">{first.question}</span>
            <small>{first.taskId !== null ? `任务咨询 #${first.taskId}` : thread.length > 1 ? `独立咨询 · ${thread.length - 1} 次追问` : '独立咨询'} · {time(last.createdAt)}</small>
          </a>
        })}
        {!threads.length && <div className="mail-empty"><Inbox/>
          {!letters ? '正在读取信件…' : !desk.agents.length ? <a href="#agents">先添加成员</a> : address ? '这位成员还没有收到邮件' : '还没有邮件'}
        </div>}
      </section>
      <section className="panel mail-paper" aria-label="阅读邮件">
        <a className="mail-back" href="#mail"><ArrowLeft/>返回信箱</a>
        {current ? <Letter key={current.id} mail={current} letters={thread?.toReversed() ?? []} desk={desk} refresh={refresh} reload={reload} delivered={delivered}/> :
          <div className="mail-empty">{!letters ? '正在读取信件…' : initialId !== undefined ? '找不到这封邮件' :
            <><h2>直接向成员提问</h2>无需先建任务。仅投递不启动模型，唤醒后才会回复。</>}</div>}
      </section>
    </div>
    {(writing || composeFor !== undefined) && <Compose key={composeFor} desk={desk} recipient={composeFor ?? address}
      close={() => { write(false); if (composeFor !== undefined) location.hash = 'mail' }} delivered={delivered}/>}
  </div>
}

export function LetterDialog({ desk, id, refresh, close }: Props & { id: number; close: () => void }) {
  const { letters, offline, reload } = useMail()
  const mail = letters?.find(m => m.id === id && m.taskId !== null)
  return <Modal title="任务咨询" close={close}>
    {offline && <div role="alert">信箱未同步，正在重连。</div>}
    {mail ? <Letter key={id} mail={mail} desk={desk} refresh={refresh} reload={reload} closeDialog={close}/> :
      <p>{letters ? '找不到这封咨询' : '正在读取咨询…'}</p>}
  </Modal>
}

function Letter({ desk, mail, letters = [], refresh, reload, delivered, closeDialog }: Props & {
  mail: Mail; reload: () => void
} & (
  | { letters: Mail[]; delivered: (mail: Mail) => void; closeDialog?: never }
  | { closeDialog: () => void; letters?: never; delivered?: never }
)) {
  const [editor, edit] = useState<'followup' | 'excerpt'>()
  const [posted, setPosted] = useState<number>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const task = desk.tasks.find(t => t.id === mail.taskId)
  const target = desk.tasks.find(t => t.id === posted)
  const prior: Mail[] = []
  let parent = mail.replyTo
  for (const letter of letters) {
    if (parent === null) break
    if (letter.id === parent) {
      prior.push(letter)
      parent = letter.replyTo
    }
  }
  const close = () => edit(undefined)
  async function act(action: 'wake' | 'stop') {
    setBusy(true); setError('')
    try {
      await api(`/mail/${mail.id}/${action}`, {})
      reload()
      if (task) void refresh()
    } catch (e) { setError(String(e)) }
    finally { setBusy(false) }
  }
  const excerpt = editor === 'excerpt' && <Excerpt desk={desk} mail={mail} close={close}
    shared={id => { setPosted(id); close(); void refresh() }}/>
  if (excerpt && closeDialog) return <><h3>摘录到任务</h3>{excerpt}</>
  return <article className="mail-detail">
    <div className="line">
      {task ? <a className="flex" href={taskLink(task, mail.runId ?? undefined)} onClick={closeDialog}>任务咨询 #{task.id} · {summarize(task).title} <ArrowUpRight/></a> :
        <small>{mail.taskId !== null ? `任务咨询 #${mail.taskId}` : mail.replyTo ? '独立追问 · 不读取项目' : '独立咨询 · 不读取项目'}</small>}
      <strong role="status" className="end" data-state={mail.status}>{states[mail.status]}</strong>
    </div>
    <h2>{mail.fromName} 发给 {mail.toName}</h2>
    <small>{time(mail.createdAt)} · {mail.provider} / {mail.model}</small>
    {mail.taskId !== null && <p className="notice">这是成员间的定向咨询，原信和回复不会自动写入黑板。</p>}
    {!!prior.length && <details className="mail-context">
      <summary>此前 {prior.length} 轮问答</summary>
      {prior.reverse().map(m => <section key={m.id}>
        <a href={`#mail/${m.id}`}>{m.replyTo ? '此前追问' : '原问题'} · {time(m.createdAt)} <ArrowUpRight/></a>
        <p>{m.question}</p><strong>{m.toName} 的回复</strong><p>{m.answer}</p>
      </section>)}
    </details>}
    <p className="mail-question">{mail.question}</p>
    {mail.status === 'queued' && mail.runId === null && <div className="mail-wake">
      <small>唤醒会把问题{mail.replyTo && '和此前问答'}发给上述模型，{desk.lab ? '本次为演练。' : '可能产生费用。'}</small>
      <button className="primary" disabled={busy} onClick={() => void act('wake')}><Send/>唤醒并请求回复</button>
    </div>}
    {mail.status === 'running' && <button disabled={busy} onClick={() => void act('stop')}><Square/>停止回复</button>}
    {mail.error && <div role="alert">{mail.error}</div>}
    {error && <div role="alert">{error}</div>}
    {mail.answer && <>
      <h3>{mail.toName} 的回复</h3>
      <p className="mail-answer">{mail.answer}</p>
      <div className="line">
        {mail.runId === null && <button onClick={() => edit('followup')}><Reply/>追问</button>}
        <button onClick={() => edit('excerpt')}><Quote/>摘录到任务</button>
      </div>
      {target && <div className="mail-posted" role="status"><a href={taskLink(target)} onClick={closeDialog}>已写入任务 #{target.id} 的黑板 <ArrowUpRight/></a></div>}
    </>}
    {letters.filter(m => m.replyTo === mail.id).map(m => <a className="mail-next line" key={m.id} href={`#mail/${m.id}`}>
      <Reply/>后续追问 <span className="cut flex">{m.question}</span><small>{states[m.status]}</small>
    </a>)}
    {excerpt && <Modal title="摘录到任务" close={close}>{excerpt}</Modal>}
    {editor === 'followup' && delivered && <Compose desk={desk} prior={mail} recipient={mail.agentId} close={close} delivered={delivered}/>}
  </article>
}

export function Compose({ desk, recipient, prior, close, delivered }: {
  desk: Desk; recipient: number | string; prior?: Mail; close: () => void; delivered: (mail: Mail) => void
}) {
  const [question, write] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = useRef('')
  const agent = desk.agents.find(a => a.id === Number(recipient))
  async function submit(agentId: number, wake: boolean) {
    setBusy(true); setError('')
    request.current ||= crypto.randomUUID()
    let mail: Mail | undefined
    try {
      mail = await api('/mail', { requestId: request.current, question, agentId, replyTo: prior?.id }) as Mail
      if (wake) await api(`/mail/${mail.id}/wake`, {})
      delivered(mail)
    } catch (e) { setError((mail ? '已投递，未能确认唤醒。' : '') + String(e)) }
    finally { setBusy(false) }
  }
  return <Modal title={prior ? `追问 ${agent?.name}` : '写邮件'} close={busy ? () => {} : close}>
    <form className="mail-editor" onChange={() => { request.current = '' }} onSubmit={e => {
      e.preventDefault()
      const agentId = prior?.agentId ?? Number(new FormData(e.currentTarget).get('agentId'))
      void submit(agentId, (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'wake')
    }}>
      {prior ? <><p className="notice">原问题：{prior.question}</p><small>收件人：{agent?.name} · {agent?.provider} / {agent?.model}</small></> :
        <label>收件人<select disabled={busy} name="agentId" required data-initial-focus={agent ? undefined : true} defaultValue={agent?.id ?? ''}>
          <option value="" disabled>请选择成员</option>
          {desk.agents.map(a => <option key={a.id} value={a.id}>{a.name} · {a.provider} / {a.model}</option>)}
        </select></label>}
      <label>{prior ? '追问内容' : '问题'}<textarea data-initial-focus={agent ? true : undefined} rows={5} required disabled={busy} value={question} onChange={e => write(e.target.value)}/></label>
      <small>仅投递不调用模型。唤醒会发送本次问题{prior && '和此前问答'}，{desk.lab ? '本次为演练。' : '可能产生费用。'}收件人不能读取项目。</small>
      {error && <div role="alert">{error}</div>}
      <footer className="line">
        <button type="button" disabled={busy} onClick={close}>取消</button>
        <button disabled={busy || !question.trim()}>仅投递</button>
        <button className="primary" value="wake" disabled={busy || !question.trim()}>投递并唤醒</button>
      </footer>
    </form>
  </Modal>
}

function Excerpt({ desk, mail, close, shared }: {
  desk: Desk; mail: Mail; close: () => void; shared: (id: number) => void
}) {
  const [text, write] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = useRef('')
  async function submit(taskId: number) {
    setBusy(true); setError('')
    request.current ||= crypto.randomUUID()
    try {
      await api(`/tasks/${taskId}/board`, { kind: 'note', text: text.trim(), requestId: request.current })
      shared(taskId)
    } catch (e) { setError(String(e)) }
    finally { setBusy(false) }
  }
  return <form className="mail-editor" onChange={() => { request.current = '' }} onSubmit={e => {
    e.preventDefault()
    void submit(Number(new FormData(e.currentTarget).get('taskId')))
  }}>
    <label>在回复中选取原文<textarea rows={6} readOnly value={mail.answer ?? ''} onSelect={e => {
      const { value, selectionStart, selectionEnd } = e.currentTarget
      if (selectionStart !== selectionEnd) { write(value.slice(selectionStart, selectionEnd)); request.current = '' }
    }}/></label>
    <label>要公开的结论<textarea required rows={3} value={text} onChange={e => write(e.target.value)} placeholder="选取原文或输入结论"/></label>
    <label>目标任务<select name="taskId" required defaultValue={desk.tasks.find(t => t.id === mail.taskId)?.id ?? ''}><option value="" disabled>请选择任务</option>
      {desk.tasks.map(t => <option key={t.id} value={t.id}>#{t.id} {summarize(t).title}{t.archivedAt ? '（已归档）' : ''}</option>)}
    </select></label>
    <small>{desk.tasks.length ? '任务参与者会看到上面的结论。原信和其余回复不公开。' : '请先新建任务。'}</small>
    {error && <div role="alert">{error}</div>}
    <footer className="line">
      <button type="button" onClick={close}>取消</button>
      <button className="primary" disabled={busy || !text.trim() || !desk.tasks.length}>写入黑板</button>
    </footer>
  </form>
}
