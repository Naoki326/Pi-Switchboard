import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft, ArrowUpRight, ChevronDown, CornerDownRight, LockKeyhole, MessagesSquare, Plus, Quote,
  Reply, Search, Send, Square, Zap,
} from 'lucide-react'
import type { Mail } from '../src/mail.ts'
import type { Agent, Desk, Model } from '../src/model.ts'
import { Avatar } from './avatar.tsx'
import { api } from './forms.tsx'
import { Formatted } from './history.tsx'
import { Share } from './share.tsx'
import { mailStatus, taskLink, time } from './work.ts'
import './mail.css'

export type Chat = { kind: 'people' } | { kind: 'person'; id: number } | { kind: 'thread'; id: number }

type Props = {
  desk: Desk
  refresh: () => Promise<void>
  mail: ReturnType<typeof useMail>
  chat: Chat
  select: (chat: Chat) => void
}

export function useMail() {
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
        running = list.some((m) => m.status === 'running')
      } catch {
        if (active) setOffline(true)
      }
      if (active) timer = setTimeout(load, running ? 750 : 4000)
    }
    void load()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [revision])
  return { letters, offline, reload: () => revise((n) => n + 1) }
}

// 信箱按投递倒序返回。列表按根问题聚合，但阅读和追问只沿所选信封的祖先链。
function indexMail(letters: Mail[]) {
  const byId = new Map<number, Mail>()
  const children = new Map<number, Mail[]>()
  const roots = new Map<number, Mail>()
  for (const m of letters.toReversed()) {
    byId.set(m.id, m)
    roots.set(m.id, m.replyTo === null ? m : roots.get(m.replyTo)!)
    if (m.replyTo !== null) {
      const replies = children.get(m.replyTo) ?? []
      replies.push(m)
      children.set(m.replyTo, replies)
    }
  }
  const topics = new Map<Mail, Mail>()
  const frequency = new Map<number, number>()
  for (const m of letters) {
    const root = roots.get(m.id)!
    if (!topics.has(root)) topics.set(root, m)
    if (m.taskId === null) frequency.set(m.agentId, (frequency.get(m.agentId) ?? 0) + 1)
  }
  return { byId, children, roots, frequency, topics: [...topics] }
}

function SentAt({ iso, compact = false }: { iso: string; compact?: boolean }) {
  const date = new Date(iso)
  const now = new Date()
  const clock = date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
  const day = date.toLocaleDateString('zh-CN', {
    year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
    month: 'numeric', day: 'numeric',
  })
  const label = date.toDateString() === now.toDateString() ? clock : compact ? day : `${day} ${clock}`
  return <time dateTime={iso} title={'投递于 ' + time(iso)}>{label}</time>
}

function Portrait({ mail }: { mail: Mail }) {
  if (mail.fromId === null) return <Avatar id={mail.agentId} size={42} />
  return (
    <span className="mail-pair">
      <Avatar id={mail.fromId} size={28} />
      <Avatar id={mail.agentId} size={28} />
    </span>
  )
}

function Topics({ topics, select }: Pick<Props, 'select'> & { topics: [Mail, Mail][] }) {
  return topics.map(([first, last]) => (
    <button type="button" className="mail-topic" key={last.id} onClick={() => select({ kind: 'thread', id: last.id })}>
      <Portrait mail={last} />
      <span className="mail-summary">
        <span className="mail-line">
          <strong className="mail-cut">
            {last.taskId !== null && `${last.fromName} → `}{last.toName}
          </strong>
          <small>投递 <SentAt iso={last.createdAt} compact /></small>
        </span>
        {(last.answer || last !== first) && (
          <span className="mail-cut mail-subject">{first.question}</span>
        )}
        <span className="mail-line">
          {last.taskId !== null && <small className="mail-tag">任务咨询 #{last.taskId}</small>}
          <span className="mail-cut mail-preview">
            {!last.answer && last.taskId === null && '我：'}{last.answer ?? last.question}
          </span>
          <small data-state={last.status}>{mailStatus[last.status]}</small>
        </span>
      </span>
    </button>
  ))
}

type Draft = { text: string; requestId?: string; sending?: boolean; error?: string }

function Inbox({ desk, mail, select, index, drafts }: Pick<Props, 'desk' | 'mail' | 'select'> & {
  index: ReturnType<typeof indexMail>
  drafts: Record<string, Draft>
}) {
  const [search, setSearch] = useState('')
  const [expanded, expand] = useState(false)
  const query = search.trim().toLowerCase()
  const contacts = desk.agents
    .filter((a) => !query || `${a.name} ${a.role}`.toLowerCase().includes(query))
    .sort((a, b) => (index.frequency.get(b.id) ?? 0) - (index.frequency.get(a.id) ?? 0))
  // 搜索直接打开命中的信封，包括不在最新分支上的问答。
  const topics: [Mail, Mail][] = query
    ? (mail.letters ?? [])
        .filter((m) => [m.fromName, m.toName, m.question, m.answer].some((text) => text?.toLowerCase().includes(query)))
        .map((m) => [m, m])
    : index.topics
  return (
    <>
      <label className="mail-search">
        <Search />
        <input
          type="search"
          aria-label="搜索对话"
          placeholder="搜索同事或消息"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </label>
      <div className="mail-scroll mail-inbox" key={query}>
        {contacts.length > 0 && (
          <>
            <div className="mail-line mail-caption">
              <h3>{query ? '联系人' : '常用联系人'}</h3>
              {contacts.length > 4 && (
                <button aria-expanded={expanded} onClick={() => expand(!expanded)}>
                  {expanded ? '收起' : `全部 ${contacts.length}`} <ChevronDown />
                </button>
              )}
            </div>
            <div className="mail-contacts" data-expanded={expanded}>
              {contacts.map((a) => (
                <button
                  className="mail-person"
                  key={a.id}
                  aria-label={'找' + a.name + '聊聊'}
                  title={`${a.name} · ${a.role}`}
                  onClick={() => select({ kind: 'person', id: a.id })}
                >
                  <Avatar id={a.id} size={44} />
                  <span className="mail-cut">{a.name}</span>
                  {drafts[`person:${a.id}`]?.text && <small>草稿</small>}
                </button>
              ))}
            </div>
          </>
        )}
        {!desk.agents.length && !query && <p className="mail-empty">在团队中添加成员后，就能直接聊聊。</p>}
        <div className="mail-caption"><h3>{query ? '消息结果' : '最近会话'}</h3></div>
        <Topics topics={topics} select={select} />
        {!topics.length && (
          <div className="mail-empty">
            <MessagesSquare />
            <p>{!mail.letters ? '正在读取对话…' : query ? '没有匹配的消息' : '还没有对话'}</p>
            {!query && contacts.length > 0 && <small>点上方头像，聊聊你的想法。</small>}
          </div>
        )}
      </div>
    </>
  )
}

function Activation({ model, prior, lab }: { model: Model; prior: boolean; lab: boolean }) {
  return (
    <small className="mail-cost">
      唤醒将本次问题{prior && '及本分支的历史问答'}发给 {model.provider} / {model.model}，
      <strong>{lab ? '模拟演练，不产生实际费用。' : '可能产生费用。'}</strong>
    </small>
  )
}

function Composer({
  agent,
  prior,
  lab,
  draft,
  write,
  send,
}: {
  agent: Agent
  prior?: Mail
  lab: boolean
  draft: Draft
  write: (draft: Draft) => void
  send: (wake: boolean) => void
}) {
  const disabled = draft.sending || !draft.text.trim()
  return (
    <form
      className="mail-composer"
      onSubmit={(e) => {
        e.preventDefault()
        send(false)
      }}
    >
      {prior && <small className="mail-cut mail-replying"><Reply /> 追问 {agent.name} · {prior.question}</small>}
      <textarea
        aria-label="对话内容"
        rows={2}
        required
        value={draft.text}
        disabled={draft.sending}
        placeholder={prior ? '接着聊…' : `和${agent.name}聊点什么？`}
        onChange={(e) => write({ text: e.target.value })}
      />
      <div className="mail-hint">
        <small>仅投递不调用模型，不会自动回复。</small>
        <Activation model={agent} prior={!!prior} lab={lab} />
      </div>
      {draft.error && <div role="alert">{draft.error}</div>}
      <div className="mail-send">
        <button className="primary" type="submit" disabled={disabled}>
          <Send /> 仅投递
        </button>
        <button type="button" onClick={() => send(true)} disabled={disabled}>
          <Zap /> 投递并唤醒
        </button>
      </div>
    </form>
  )
}

type Action = { command: 'wake' | 'stop'; error?: string }

function Thread({
  desk,
  refresh,
  current,
  index,
  select,
  reply,
}: Pick<Props, 'desk' | 'refresh' | 'select'> & {
  current: Mail
  index: ReturnType<typeof indexMail>
  reply: (m: Mail) => void
}) {
  const [sharing, share] = useState<Mail>()
  const anchor = useRef<HTMLElement>(null)
  const opened = useRef(false)
  const path = [current]
  for (let id = current.replyTo; id !== null;) {
    const parent = index.byId.get(id)!
    path.push(parent)
    id = parent.replyTo
  }
  path.reverse()
  const task = desk.tasks.find((t) => t.id === current.taskId)
  useLayoutEffect(() => {
    if (current.replyTo === null) return
    const section = anchor.current!
    const scroll = section.closest('.mail-scroll')!
    // 首次定位到本轮；回信到达时，避免把正在翻看历史的人拉回来。
    const top = section.offsetTop - scroll.scrollTop
    if (!opened.current || (top >= 0 && top < scroll.clientHeight)) scroll.scrollTop = section.offsetTop
    opened.current = true
  }, [current.id, current.replyTo, current.status])
  return (
    <>
      {current.taskId !== null && (
        <div className="mail-origin">
          {task ? (
            <a href={taskLink(task, current.runId ?? undefined)}>
              任务咨询 #{task.id} · {task.goal} <ArrowUpRight />
            </a>
          ) : (
            <strong>任务咨询 #{current.taskId}</strong>
          )}
          <p>由原执行发起，只读同一项目。回复回到原咨询，不自动写入黑板。</p>
        </div>
      )}
      {path.map((m, i) => (
        <section key={m.id} className="mail-turn" ref={m === current ? anchor : undefined}>
          <div className="mail-message" data-mine={m.taskId === null}>
            <Avatar id={m.fromId ?? 0} size={32} />
            <div className="mail-body">
              <div className="mail-meta">
                <strong>{m.fromName}{m.replyTo !== null && ' · 追问'}</strong>
                <SentAt iso={m.createdAt} />
              </div>
              <p className="mail-question">{m.question}</p>
            </div>
          </div>
          <div className="mail-message">
            <Avatar id={m.agentId} size={32} />
            <div className="mail-body">
              <div className="mail-meta">
                <strong>{m.toName}</strong>
                <small role="status" data-state={m.status}>{mailStatus[m.status]}</small>
              </div>
              {m.answer && <div className="mail-answer"><Formatted text={m.answer} /></div>}
              {m.error && <div role="alert">{m.error}</div>}
              {m.status !== 'queued' && (
                <small className="mail-model">{m.provider} / {m.model}{desk.lab && ' · 模拟演练'}</small>
              )}
              {m.answer && (
                <div className="mail-tools">
                  {m.taskId === null && <button onClick={() => reply(m)}><Reply /> 追问</button>}
                  <button onClick={() => share(m)}><Quote /> 带到工作</button>
                </div>
              )}
            </div>
          </div>
          {index.children
            .get(m.id)
            ?.filter((child) => child !== path[i + 1])
            .map((child) => (
              <button key={child.id} className="mail-branch" onClick={() => select({ kind: 'thread', id: child.id })}>
                <CornerDownRight />
                <span className="mail-cut">其他追问：{child.question}</span>
                <small data-state={child.status}>{mailStatus[child.status]}</small>
              </button>
            ))}
        </section>
      ))}
      {sharing && <Share desk={desk} mail={sharing} refresh={refresh} close={() => share(undefined)} />}
    </>
  )
}

export function Conversations({ desk, refresh, mail, chat, select }: Props) {
  const { letters, offline, reload } = mail
  const index = useMemo(() => indexMail(letters ?? []), [letters])
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [actions, setActions] = useState<Record<number, Action | undefined>>({})
  const [receipt, setReceipt] = useState<Mail>()
  const key = chat.kind === 'people' ? 'people' : `${chat.kind}:${chat.id}`
  const view = useRef(0)
  const panel = useRef<HTMLDivElement>(null)
  const focusReply = useRef(false)
  function focusEditor() {
    panel.current?.querySelector<HTMLTextAreaElement>('.mail-composer textarea')?.focus({ preventScroll: true })
  }
  useLayoutEffect(() => {
    view.current++
    if (chat.kind === 'person' || focusReply.current) focusEditor()
    focusReply.current = false
  }, [key])
  const current =
    chat.kind === 'thread' ? (index.byId.get(chat.id) ?? (receipt?.id === chat.id ? receipt : undefined)) : undefined
  const agent = desk.agents.find((a) => a.id === (chat.kind === 'person' ? chat.id : current?.agentId))
  const draft = drafts[key] ?? { text: '' }
  const write = (value: Draft) => setDrafts((all) => ({ ...all, [key]: value }))

  function reply(m: Mail) {
    if (m === current) return focusEditor()
    focusReply.current = true
    select({ kind: 'thread', id: m.id })
  }

  async function act(m: Mail, command: Action['command']) {
    const update = (state?: Action) => setActions((all) => ({ ...all, [m.id]: state }))
    update({ command })
    try {
      await api(`/mail/${m.id}/${command}`, {})
      update()
    } catch (e) {
      update({ command, error: (command === 'wake' ? '已投递，未能确认唤醒。' : '未能确认停止。') + String(e) })
    } finally {
      reload()
    }
  }

  async function send(agentId: number, wake: boolean) {
    const origin = view.current
    const requestId = draft.requestId ?? crypto.randomUUID()
    write({ text: draft.text, requestId, sending: true })
    let sent: Mail
    try {
      sent = await api('/mail', { requestId, agentId, question: draft.text, replyTo: current?.id })
    } catch (e) {
      write({ text: draft.text, requestId, error: String(e) })
      return
    }
    write({ text: '' })
    // 投递成功即结束这份草稿。唤醒只操作回执，不再导航，也不因失败重投。
    if (origin === view.current) {
      setReceipt(sent)
      select({ kind: 'thread', id: sent.id })
    }
    if (wake && sent.status === 'queued') void act(sent, 'wake')
    else reload()
  }

  const back = (
    <button className="mail-back" aria-label="返回同事与话题" onClick={() => select({ kind: 'people' })}>
      <ArrowLeft />
    </button>
  )
  const taskMail = current && current.taskId !== null
  const topic = current && (index.roots.get(current.replyTo ?? current.id) ?? current)
  const pending = current && actions[current.id]
  const action = pending?.command === (current?.status === 'queued' ? 'wake' : 'stop') ? pending : undefined
  const topics = index.topics.filter(([m]) => m.taskId === null && m.agentId === agent?.id)
  return (
    <div className="mail-panel" ref={panel}>
      {offline && <div role="alert">对话未同步，正在重连。</div>}
      {chat.kind === 'people' ? (
        <Inbox desk={desk} mail={mail} index={index} drafts={drafts} select={select} />
      ) : (
        <>
          <div className="mail-heading">
            {back}
            {current ? <Portrait mail={current} /> : agent && <Avatar id={agent.id} size={42} />}
            <div className="mail-identity">
              <h3 className="mail-cut">
                {taskMail ? `${current.fromName} → ${current.toName}` : (agent?.name ?? current?.toName)}
              </h3>
              {taskMail ? (
                <small>任务咨询 #{current.taskId} · 只读</small>
              ) : topic && topics.some(([, last]) => last.id !== current?.id) ? (
                <label className="mail-picker">
                  <span className="mail-cut">话题 · {topic.question}</span><ChevronDown />
                  <select
                    aria-label="切换最近话题"
                    value=""
                    onChange={(e) => select({ kind: 'thread', id: Number(e.target.value) })}
                  >
                    <option value="" disabled>最近话题</option>
                    {topics.map(([first, last]) => (
                      <option key={first.id} value={last.id}>
                        #{first.id} · {first.question.slice(0, 32)}{first.question.length > 32 && '…'} · {mailStatus[last.status]}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <small className="mail-cut">{topic ? `话题 · ${topic.question}` : '独立对话 · 新话题'}</small>
              )}
            </div>
            {current && !taskMail && (
              <button onClick={() => select({ kind: 'person', id: current.agentId })}>
                <Plus />
                另起话题
              </button>
            )}
          </div>
          <div className="mail-scroll mail-detail" key={key}>
            {!taskMail && agent && (
              <p className="mail-scope"><LockKeyhole /> 不读取项目或其他话题，不自动公开。</p>
            )}
            {current && (
              <Thread
                desk={desk}
                refresh={refresh}
                current={current}
                index={index}
                select={select}
                reply={reply}
              />
            )}
            {chat.kind === 'person' && agent && (
              <>
                <div className="mail-intro">
                  <Avatar id={agent.id} size={68} />
                  <h3>{agent.name}</h3>
                  <p>{agent.role}</p>
                </div>
                {topics.length > 0 && (
                  <>
                    <div className="mail-caption"><h3>最近话题</h3><small>点开接着聊</small></div>
                    <Topics topics={topics} select={select} />
                  </>
                )}
              </>
            )}
            {chat.kind === 'person' && !agent && <p className="mail-empty">找不到这位同事。</p>}
            {chat.kind === 'thread' && !current && (
              <p className="mail-empty">{letters ? '找不到这封信。' : '正在读取对话…'}</p>
            )}
          </div>
          {agent && (chat.kind === 'person' || (current?.answer && !taskMail)) && (
            <Composer
              key={`composer:${key}`}
              agent={agent}
              prior={current}
              lab={desk.lab}
              draft={draft}
              write={write}
              send={(wake) => void send(agent.id, wake)}
            />
          )}
          {current?.status === 'queued' && !taskMail && (
            <div className="mail-pending">
              <strong>{action && !action.error ? '正在请求唤醒…' : '已投递，尚未唤醒。'}</strong>
              <Activation model={current} prior={current.replyTo !== null} lab={desk.lab} />
              {action?.error && <div role="alert">{action.error}</div>}
              <button disabled={!!action && !action.error} onClick={() => act(current, 'wake')}>
                <Zap /> 唤醒并请求回复
              </button>
            </div>
          )}
          {current?.status === 'running' && !taskMail && (
            <div className="mail-pending">
              {action?.error && <div role="alert">{action.error}</div>}
              <button disabled={!!action && !action.error} onClick={() => act(current, 'stop')}>
                <Square /> 停止回复
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
