import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown, ArrowLeft, ArrowUpRight, ChevronDown, CornerDownRight, LockKeyhole, Plus, Quote,
  Reply, Search, Send, Square, X,
} from 'lucide-react'
import type { Mail } from '../src/mail.ts'
import { AttachButton, DraftFiles, SentFiles, sendMail, subject } from './MailAttachments.tsx'
import { HandoffCard } from './HandoffCard.tsx'
import { handoffCommand } from '../src/handoff-command.ts'
import { addressedRelease } from '../src/release-command.ts'
import { MailWork } from './MailWork.tsx'
import type { Agent, Desk, Model } from '../src/model.ts'
import { PresetPicker } from './selection.tsx'
import { selected } from '../src/choices.ts'
import { Avatar } from './avatar.tsx'
import { ApprovalRequest } from './ApprovalRequest.tsx'
import { api, FastButton } from './forms.tsx'
import { ExtensionCommands, type DraftOperation, type ExtensionResult } from './ExtensionCommands.tsx'
import { Formatted } from './history.tsx'
import { Share } from './share.tsx'
import { deliveries, mailStatus, taskLink, time } from './work.ts'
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

// 同一工作的其他交付也可以追问。打开最新回信，仍沿原话题绑定到当时所读的交付。
export function TaskInquiries({ task, letters, openChat }: {
  task: Desk['tasks'][number]; letters: Mail[]; openChat: (chat: Chat) => void
}) {
  const inquiries = letters.filter(m => m.taskId === task.id && m.runId && m.fromId === null)
  if (!inquiries.length) return null
  return <section className="task-family task-inquiries">
    <h2>成果追问</h2>
    {indexMail(inquiries).topics.map(([first, last]) =>
      <button key={first.id} onClick={() => openChat({ kind: 'thread', id: last.id })}>
        <span className="cut">{subject(first)}</span>
        <small>{last.toName} · {mailStatus[last.status]}</small>
      </button>)}
  </section>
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
  return <time dateTime={iso} title={'发送于 ' + time(iso)}>{label}</time>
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

// 让长消息中命中的文字也出现在单行预览内，打开时仍读取整封原信。
function Match({ text, query }: { text: string; query: string }) {
  const start = query ? text.toLowerCase().indexOf(query) : -1
  if (start < 0) return text
  const before = Array.from(text.slice(0, start))
  return (
    <>
      {before.length > 4 && '…'}{before.slice(-4).join('')}
      <mark>{text.slice(start, start + query.length)}</mark>{text.slice(start + query.length)}
    </>
  )
}

function MailState({ desk, mail }: { desk: Desk; mail: Mail }) {
  const waiting = desk.approvals?.some(item => item.mailId === mail.id)
  return <small role="status" data-state={waiting ? 'approval' : mail.status}>
    {waiting ? '等待你确认' : mailStatus[mail.status]}
  </small>
}

function taskTopic(mail: Mail) {
  return `${mail.fromId === null ? '成果追问' : '任务咨询'} #${mail.taskId}`
}

function Topics({ desk, topics, select, query = '' }: Pick<Props, 'select' | 'desk'> & { topics: [Mail, Mail][]; query?: string }) {
  return topics.map(([first, last]) => (
    <button type="button" className="mail-topic" key={last.id} onClick={() => select({ kind: 'thread', id: last.id })}>
      <Portrait mail={last} />
      <span className="mail-summary">
        <span className="mail-line">
          <strong className="mail-cut">
            {last.taskId !== null && <><Match text={last.fromName} query={query} /> → </>}
            <Match text={last.toName} query={query} />
          </strong>
          <small>发送 <SentAt iso={last.createdAt} compact /></small>
        </span>
        {(last.answer || last !== first || last.taskId !== null) && (
          <span className="mail-cut mail-subject"><Match text={subject(first)} query={query} /></span>
        )}
        <span className="mail-line">
          {last.taskId !== null && <small className="mail-tag">{taskTopic(last)}</small>}
          {(last.answer || last.taskId === null) && (
            <span className="mail-cut mail-preview">
              {!last.answer && '我：'}<Match text={last.answer ?? subject(last)} query={query} />
            </span>
          )}
          <MailState desk={desk} mail={last} />
        </span>
      </span>
    </button>
  ))
}

function Envelope() {
  return (
    <svg className="mail-envelope" viewBox="0 0 152 108" fill="none" aria-hidden="true">
      <ellipse cx="74" cy="96" rx="45" ry="4" fill="currentColor" opacity=".09" />
      <path d="M12 68C4 37 39 25 45 46S14 58 31 34Q48 11 96 26" stroke="currentColor"
        strokeWidth="1.6" strokeDasharray="3 5" strokeLinecap="round" opacity=".5" />
      <g transform="rotate(-7 73 65)">
        <path d="M34 52 68 25Q73 21 78 25L112 52V81Q112 89 104 89H42Q34 89 34 81Z" fill="var(--accent)" />
        <rect x="44" y="34" width="58" height="48" rx="5" fill="var(--raised)" />
        <path d="M54 45H79M54 52H90" stroke="currentColor" strokeWidth="3" strokeLinecap="round" opacity=".42" />
        <path d="M34 52 73 73 112 52V81Q112 89 104 89H42Q34 89 34 81Z" fill="currentColor" />
        <path d="M34 52 73 73 112 52V81Q112 89 104 89H42Q34 89 34 81Z" fill="var(--surface)" opacity=".61" />
        <path d="M36 87 68 66Q73 63 78 66L110 87Q108 89 104 89H42Q38 89 36 87Z" fill="currentColor" opacity=".36" />
      </g>
      <path d="M97 20 139 7 124 39 114 29 108 35 107 25Z" fill="currentColor" />
      <path d="M97 20 139 7 107 25Z" fill="var(--surface)" opacity=".6" />
      <path d="M107 25 139 7 112 28 108 35Z" fill="var(--accent)" />
    </svg>
  )
}

type Draft = {
  text: string
  files?: File[]
  handoffRevision?: string
  confirmTools?: boolean
  codexFast?: boolean
  extension?: { id?: string; status?: string[]; flags?: ExtensionResult['flags']; running?: boolean }
  presetId?: string
  requestId?: string
  sending?: boolean
  error?: string
}

function Inbox({ desk, mail, select, index, drafts }: Pick<Props, 'desk' | 'mail' | 'select'> & {
  index: ReturnType<typeof indexMail>
  drafts: Record<string, Draft>
}) {
  const [search, setSearch] = useState('')
  const searchBox = useRef<HTMLInputElement>(null)
  const [expanded, expand] = useState(false)
  const query = search.trim().toLowerCase()
  const contacts = desk.agents
    .filter((a) => !query || `${a.name} ${a.role}`.toLowerCase().includes(query))
    .sort((a, b) => (index.frequency.get(b.id) ?? 0) - (index.frequency.get(a.id) ?? 0))
  // 搜索直接打开命中的信封，包括不在最新分支上的问答。
  const topics: [Mail, Mail][] = query
    ? (mail.letters ?? [])
        .filter((m) => [m.fromName, m.toName, m.question, m.answer, ...m.attachments?.map(f => f.name) ?? []].some((text) => text?.toLowerCase().includes(query)))
        .map((m) => [m, m])
    : index.topics
  return (
    <>
      <div className="mail-search">
        <Search />
        <input
          ref={searchBox}
          type="search"
          aria-label="搜索对话"
          placeholder="搜索同事或消息"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {search && (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => {
              setSearch('')
              searchBox.current?.focus()
            }}
          >
            <X />
          </button>
        )}
      </div>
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
                  <Avatar id={a.id} size={46} />
                  <span className="mail-cut"><Match text={a.name} query={query} /></span>
                  {query && a.role.toLowerCase().includes(query) && (
                    <small className="mail-cut"><Match text={a.role} query={query} /></small>
                  )}
                  {(drafts[`person:${a.id}`]?.text || !!drafts[`person:${a.id}`]?.files?.length) && <small className="mail-draft">草稿</small>}
                </button>
              ))}
            </div>
          </>
        )}
        {(contacts.length > 0 || topics.length > 0) && (
          <div className="mail-caption">
            <h3>{query ? '消息结果' : '最近会话'}</h3>
            {query && mail.letters && <small>{topics.length} 封</small>}
          </div>
        )}
        <Topics desk={desk} topics={topics} select={select} query={query} />
        {!topics.length && (
          <div className="mail-empty" role="status">
            {!mail.letters ? '正在读取对话…' : query ? (
              <>
                <Search />
                <p>{contacts.length ? '没有匹配的消息' : '没有匹配的同事或消息'}</p>
                <small>试试姓名、职责或消息中的关键词。</small>
              </>
            ) : (
              <>
                <Envelope />
                <p>还没有对话</p>
                <small>{contacts.length ? '点上方头像，发出第一条消息。' : '在团队中添加成员后，就能直接聊聊。'}</small>
              </>
            )}
          </div>
        )}
      </div>
    </>
  )
}

function Activation({ model, prior, lab }: { model: Model; prior: boolean; lab: boolean }) {
  return (
    <small className="mail-cost">
      将本次问题{prior && '及本分支的历史问答'}发给 {model.provider} / {model.model}，
      <strong>{lab ? '模拟演练，不产生实际费用。' : '可能产生费用。'}</strong>
    </small>
  )
}

function ReleaseHint({ command }: { command: NonNullable<ReturnType<typeof addressedRelease>> }) {
  return <small className="mail-cost"><strong>确认后将上线工作 #{command.taskId} {command.prefix ? `版本 ${command.prefix}` : '的最新可发布交付'}。</strong>{command.repair ? '如有文本冲突，将调用负责人模型处理，可能产生费用。新交付需另行确认上线。' : '不调用模型。'}项目已启用 Git 自动推送时，上线成功后会公开推送正式集成提交。进度和结果会写入该工作。</small>
}

function Composer({
  agent,
  prior,
  lab,
  fast,
  draft,
  write,
  send,
}: {
  agent: Agent
  prior?: Mail
  lab: boolean
  fast?: { enabled: boolean; toggle: () => void }
  draft: Draft
  write: (draft: Draft) => void
  send: () => void
}) {
  const [dragging, drag] = useState(false)
  const files = draft.files ?? []
  const update = (changes: Partial<Draft>) => write({ ...draft, ...changes, error: undefined, requestId: undefined })
  function add(items: FileList) {
    if (!draft.sending && items.length) update({ files: [...files, ...items] })
  }
  const command = addressedRelease(draft.text)
  const confirm = draft.handoffRevision && handoffCommand(draft.text)
  const card = prior?.handoff
  const blocked = confirm && (!card || card.revision !== draft.handoffRevision || (card.status !== 'pending' && card.status !== confirm)
    ? '交办卡已变更，请清空这条消息并重新核对。'
    : confirm === 'start' && card.brief.mode === 'record' ? '此卡仅建档，请回复「仅建档」或先修改交办方式。' : '')
  const separate = !!(files.length && (command || confirm))
  const disabled = !!(draft.sending || draft.extension?.running || (!draft.text.trim() && !files.length) || blocked || separate)
  const confirmationHint = blocked || (confirm === 'cancel' ? '取消交办，未建档。'
    : confirm === 'record' ? '仅建档，不启动。'
    : `发送即授权${card?.owner}按「${card?.preset}」自主推进，${lab ? '模拟演练，不计费' : '可能多次计费'}。`)
  return (
    <form
      className="mail-composer" data-pending-handoff={card?.status === 'pending'} data-dragging={dragging}
      onPaste={e => {
        if (!e.clipboardData.files.length) return
        e.preventDefault()
        add(e.clipboardData.files)
      }}
      onDragOver={e => {
        if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); drag(true) }
      }}
      onDragLeave={e => { if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) drag(false) }}
      onDrop={e => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        drag(false)
        add(e.dataTransfer.files)
      }}
      onSubmit={(e) => {
        e.preventDefault()
        if (!disabled) send()
      }}
    >
      {!confirm && <PresetPicker agent={agent} value={draft.presetId} disabled={draft.sending}
        change={presetId => update({ presetId })}/>}
      <div className="mail-editor">
        {prior && (
          <small className="mail-cut mail-replying" title={subject(prior)}>
            <Reply /> 追问 {agent.name} · {subject(prior)}
          </small>
        )}
        {!!files.length && <DraftFiles files={files} disabled={!!draft.sending} change={files => update({ files })}/>}
        <textarea
          aria-label="对话内容"
          title={command ? '请点击「确认上线」' : 'Enter 发送，Shift + Enter 换行'}
          enterKeyHint={command ? 'enter' : 'send'}
          rows={2}
          required={!files.length}
          value={draft.text}
          disabled={draft.sending}
          placeholder={prior ? '接着聊…' : `和${agent.name}聊点什么？`}
          onKeyDown={e => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || command) return
            e.preventDefault()
            if (!disabled && !e.repeat) e.currentTarget.form?.requestSubmit()
          }}
          onChange={(e) => update({ text: e.target.value })}
        />
      </div>
      <div className="mail-hint">
        {separate ? <small role="alert">附件请与上线或交办确认分开发送。</small>
          : files.length ? <small className="mail-cost">图片随消息发给模型，文本按需读取，其他格式仅供下载。{lab ? '模拟演练，不计费。' : '可能产生费用。'}</small>
          : confirm ? <small className="mail-cost"><strong>{confirmationHint}</strong></small>
          : command ? <ReleaseHint command={command}/>
          : <Activation model={selected(agent, draft.presetId)?.model ?? agent} prior={!!prior} lab={lab} />}
      </div>
      {draft.error && <div role="alert">{draft.error}</div>}
      <div className="mail-send-row">
        <AttachButton disabled={!!draft.sending} add={add}/>
        {fast && <FastButton {...fast} disabled={draft.sending}/>}
        <button className="primary mail-send" type="submit" disabled={disabled}>
          <Send /> {draft.sending && files.length ? '发送中…' : command ? '确认上线' : '发送'}
        </button>
      </div>
    </form>
  )
}

type Action = { command: 'wake' | 'stop'; error?: string }

function ReadingPane({ current, children }: { current?: Mail; children: ReactNode }) {
  const viewport = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const [away, setAway] = useState(false)

  useLayoutEffect(() => {
    if (!current) return
    const scroll = viewport.current!
    const isReply = current.replyTo !== null
    let opened = false
    let following = false
    function track() {
      if (!scroll.clientHeight) return
      // scrollTop 可含小数，另外两个高度是整数。
      following = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 1
      setAway(!following)
    }
    function layout() {
      if (!scroll.clientHeight) return
      if (!opened) {
        // 打开原信先读本轮开头；收起的侧栏等重新可见后再定位。
        if (isReply) {
          const turn = scroll.querySelector<HTMLElement>('.mail-turn:last-of-type')!
          scroll.scrollTop = turn.offsetTop
        }
        opened = true
      } else if (following) {
        // 只在原本贴底时跟随回信或输入区高度变化。翻阅旧信时不写入滚动位置。
        scroll.scrollTop = scroll.scrollHeight
      }
      track()
    }
    layout()
    const observer = new ResizeObserver(layout)
    observer.observe(scroll)
    observer.observe(content.current!)
    scroll.addEventListener('scroll', track)
    return () => {
      observer.disconnect()
      scroll.removeEventListener('scroll', track)
    }
  }, [current?.id, current?.replyTo])

  function jumpToLatest() {
    const scroll = viewport.current!
    scroll.scrollTop = scroll.scrollHeight
    scroll.focus({ preventScroll: true })
  }

  return (
    <div className="mail-reading">
      <div className="mail-scroll mail-detail" ref={viewport} tabIndex={0}>
        <div ref={content}>{children}</div>
      </div>
      {current && away && (
        <button className="mail-latest" type="button" onClick={jumpToLatest}>
          <ArrowDown /> 回到最新消息
        </button>
      )}
    </div>
  )
}

function Thread({
  desk,
  refresh,
  current,
  origin,
  index,
  select,
  reload,
  reply,
  focus,
}: Pick<Props, 'desk' | 'refresh' | 'select'> & {
  current: Mail
  origin?: { href: string; goal: string }
  reload: () => void
  index: ReturnType<typeof indexMail>
  reply?: (m: Mail) => void
  focus?: (id: number) => void
}) {
  const [sharing, share] = useState<Mail>()
  const path = [current]
  for (let id = current.replyTo; id !== null;) {
    const parent = index.byId.get(id)!
    path.push(parent)
    id = parent.replyTo
  }
  path.reverse()
  const refs = current.taskId === null && !current.handoff && current.status !== 'queued'
    ? current.work?.ids ?? [] : []
  return (
    <>
      {current.taskId !== null && (
        <div className="mail-origin">
          {origin ? (
            <a href={origin.href}>
              {taskTopic(current)} · {origin.goal} <ArrowUpRight />
            </a>
          ) : (
            <strong>{taskTopic(current)}</strong>
          )}
          <p>{current.fromId === null ? '只解释所读交付，不安排修改。' : '由原执行发起，沿用该次调查的文件范围。'}回复只回到原咨询，不自动写入黑板。</p>
        </div>
      )}
      {path.map((m, i) => (
        <section key={m.id} className="mail-turn">
          <div className="mail-message" data-mine={m.fromId === null}>
            <Avatar id={m.fromId ?? 0} size={32} />
            <div className="mail-body">
              <div className="mail-meta">
                <strong>{m.fromName}{m.replyTo !== null && ' · 追问'}</strong>
                <SentAt iso={m.createdAt} />
              </div>
              {m.question && <p className="mail-question">{m.question}</p>}
              <SentFiles mail={m}/>
            </div>
          </div>
          <div className="mail-message">
            <Avatar id={m.agentId} size={32} />
            <div className="mail-body">
              <div className="mail-meta">
                <strong>{m.toName}</strong>
                <MailState desk={desk} mail={m} />
              </div>
              {!m.sessionId && m.work && !m.work.candidates && !!m.work.ids.length && <small>查询时的记录</small>}
              {m.answer && <div className="mail-answer">{m.sessionId ? <Formatted text={m.answer} /> : <p className="mail-record">{m.answer}</p>}</div>}
              {(m === current ? refs : m.work?.receipts?.map(r => r.taskId) ?? []).map(id => {
                const work = desk.tasks.find(t => t.id === id)
                return work && <MailWork key={id} task={work} mail={m} desk={desk} sync={() => { reload(); void refresh() }}
                  onInquiry={id => { reload(); select({ kind: 'thread', id }) }}
                  active={!!reply && m === current && !index.children.has(m.id)} focus={focus && refs.length > 1 ? () => focus(id) : undefined}/>
              })}
              {m.error && <div role="alert">{m.error}</div>}
              {m.status === 'succeeded' && !m.sessionId ? <small className="mail-model">工作台回执 · 未调用模型</small> : m.status !== 'queued' && (
                <small className="mail-model">{m.presetName && m.presetId !== 'base' && m.presetName + ' · '}{m.provider} / {m.model}{desk.lab && ' · 模拟演练'}</small>
              )}
              {m.answer && (
                <div className="mail-tools">
                  {m.fromId === null && reply && <button onClick={() => reply(m)}><Reply /> 追问</button>}
                  <button onClick={() => share(m)}><Quote /> 带到工作</button>
                </div>
              )}
            </div>
          </div>
          {m.handoff && <HandoffCard key={m.handoff.revision + m.handoff.status} mailId={m.id} card={m.handoff} agentId={m.agentId}
            desk={desk} active={!!reply && m === current} sync={() => { reload(); void refresh() }}/>}
          {m.handoff?.taskId && desk.approvals?.filter(item => item.mailId === m.id).map(item =>
            <ApprovalRequest key={item.id} item={item} refresh={refresh} />)}
          {index.children
            .get(m.id)
            ?.filter((child) => child !== path[i + 1])
            .map((child) => (
              <button key={child.id} className="mail-branch" onClick={() => select({ kind: 'thread', id: child.id })}>
                <CornerDownRight />
                <span className="mail-cut">其他追问：{subject(child)}</span>
                <MailState desk={desk} mail={child} />
              </button>
            ))}
        </section>
      ))}
      {sharing && <Share desk={desk} mail={sharing} refresh={refresh} close={() => share(undefined)} />}
    </>
  )
}

export function Conversations({ desk, refresh, mail, chat, select, visible }: Props & { visible: boolean }) {
  const { letters, offline, reload } = mail
  const index = useMemo(() => indexMail(letters ?? []), [letters])
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [actions, setActions] = useState<Record<number, Action | undefined>>({})
  const [receipt, setReceipt] = useState<Mail>()
  const [savingTopic, setSavingTopic] = useState(false)
  const [topicError, setTopicError] = useState<{ topic: number; message: string }>()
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
  const taskMail = current && current.taskId !== null
  const inquiry = taskMail && current.fromId === null ? current : undefined
  const task = taskMail && desk.tasks.find(t => t.id === current.taskId)
  const delivery = inquiry && task ? deliveries(task).find(r => r.id === inquiry.runId) : undefined
  const unavailable = !inquiry ? '' : !delivery ? '找不到所读交付，无法继续追问。'
    : !agent || delivery.agentId !== inquiry.agentId ? '原交付人已不可用，无法继续追问。' : ''
  const source = task && (!inquiry || delivery) ? {
    goal: task.goal,
    href: taskLink(task, delivery?.id ?? task.reviews.find(r => r.id === current.runId)?.parentRunId ?? current.runId ?? undefined)
      + (inquiry?.anchor ? `/inquiry/${inquiry.id}` : ''),
  } : undefined
  const draft = drafts[key] ?? { text: '', presetId: current?.presetId ?? undefined }
  const canFast = agent && desk.codexFastProviders?.includes((selected(agent, draft.presetId)?.model ?? agent).provider)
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
      update({ command, error: (command === 'wake' ? '消息已保存，未能确认处理状态。' : '未能确认停止。') + String(e) })
    } finally {
      reload()
    }
  }

  async function send(agentId: number) {
    const origin = view.current
    const requestId = draft.requestId ?? crypto.randomUUID()
    write({ ...draft, requestId, sending: true })
    let sent: Mail
    try {
      if (inquiry) {
        const { id } = await api(`/tasks/${inquiry.taskId}/inquiry`, {
          requestId, runId: inquiry.runId, replyTo: inquiry.id, question: draft.text,
        })
        write({ text: '' })
        reload()
        if (origin === view.current) select({ kind: 'thread', id })
        return
      }
      sent = await sendMail({ requestId, agentId, presetId: draft.presetId, question: draft.text, replyTo: current?.id,
        codexFast: !current && canFast ? draft.codexFast : undefined,
        extensionDraft: current ? undefined : draft.extension?.id,
        handoffRevision: handoffCommand(draft.text) ? draft.handoffRevision : undefined,
        confirmTools: current ? undefined : draft.confirmTools }, draft.files)
    } catch (e) {
      write({ ...draft, requestId, error: String(e) })
      return
    }
    write({ text: '' })
    // 迟到的回执不能切走用户正在编辑的其他话题。
    if (origin === view.current) {
      setReceipt(sent)
      select({ kind: 'thread', id: sent.id })
    }
    if (sent.status === 'queued') void act(sent, 'wake')
    else reload()
  }

  const back = (
    <button className="mail-back" aria-label="返回同事与话题" onClick={() => select({ kind: 'people' })}>
      <ArrowLeft />
    </button>
  )
  const topic = current && (index.roots.get(current.replyTo ?? current.id) ?? current)
  const fastEnabled = !!(topic ? topic.codexFast : draft.codexFast)
  const extensionPath = topic ? `/mail/${current!.id}/extensions` : `/agents/${agent?.id}/extensions`
  async function runDraft(execute: DraftOperation) {
    const draftId = topic ? undefined : draft.extension?.id ?? crypto.randomUUID()
    const extension = { ...draft.extension, id: draftId, running: true }
    write({ ...draft, extension })
    let result: ExtensionResult | undefined
    try {
      result = await execute({ editorText: draft.text, draftId, codexFast: topic ? undefined : fastEnabled })
      if (topic && result) reload()
      return result
    } finally {
      setDrafts(all => {
        const latest = all[key]
        if (latest?.extension !== extension) return all
        const next: Draft = { ...latest, extension: topic ? undefined : {
          id: draftId, status: result?.status ?? extension.status, flags: result?.flags ?? extension.flags,
        } }
        if (!topic && result?.codexFast !== undefined && latest.codexFast === draft.codexFast) next.codexFast = result.codexFast
        if (result?.editorText !== undefined && latest.text === draft.text) {
          next.text = result.editorText
          next.requestId = undefined
          next.error = undefined
        }
        return { ...all, [key]: next }
      })
    }
  }
  async function saveTopic(change: { codexFast: boolean } | { confirmTools: boolean }) {
    if (!topic) return write({ ...draft, ...change })
    setSavingTopic(true)
    setTopicError(undefined)
    try {
      const path = 'codexFast' in change ? 'codex-fast' : 'tools'
      await api(`/mail/${topic.id}/${path}`, change)
      reload()
      if ('confirmTools' in change) await refresh()
    } catch (err) {
      setTopicError({ topic: topic.id, message: String(err) })
    } finally {
      setSavingTopic(false)
    }
  }
  const pending = current && actions[current.id]
  const approvals = current && !current.handoff?.taskId ? desk.approvals?.filter(item => item.mailId === current.id) ?? [] : []
  const release = current && addressedRelease(current.question)
  const action = pending?.command === (current?.status === 'queued' ? 'wake' : 'stop') ? pending : undefined
  const topics = index.topics.filter(([m]) => m.taskId === null && m.agentId === (agent?.id ?? current?.agentId))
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
              {inquiry && source ? (
                <small>{taskTopic(inquiry)} · <a href={source.href}>{inquiry.anchor ? '回到所读片段' : '回到原交付'}</a></small>
              ) : taskMail ? (
                <small>{taskTopic(current)} · 只读</small>
              ) : topic && topics.some(([, last]) => last.id !== current?.id) ? (
                <label className="mail-picker">
                  <span className="mail-cut">话题 · {subject(topic)}</span><ChevronDown />
                  <select
                    aria-label="切换最近话题"
                    value=""
                    onChange={(e) => select({ kind: 'thread', id: Number(e.target.value) })}
                  >
                    <option value="" disabled>最近话题</option>
                    {topics.map(([first, last]) => (
                      <option key={first.id} value={last.id}>
                        #{first.id} · {subject(first).slice(0, 32)}{subject(first).length > 32 && '…'} · {desk.approvals?.some(a => a.mailId === last.id) ? '等待你确认' : mailStatus[last.status]}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <small className="mail-cut">{topic ? `话题 · ${subject(topic)}` : '独立对话 · 新话题'}</small>
              )}
            </div>
            {current && !taskMail && agent && (
              <button onClick={() => select({ kind: 'person', id: current.agentId })}>
                <Plus />
                另起话题
              </button>
            )}
          </div>
          {!taskMail && agent && (
            <label className="mail-permission" title="包括工作台管理和外部工具，可写入、调用模型和对外发送；不授予上线权限">
              本话题 MCP 工具
              <select aria-label="本话题 MCP 工具" disabled={savingTopic || draft.sending}
                value={(topic ? topic.confirmTools : draft.confirmTools) ? 'ask' : 'all'}
                onChange={e => void saveTopic({ confirmTools: e.target.value === 'ask' })}>
                <option value="all">全部允许</option>
                <option value="ask">逐次确认</option>
              </select>
            </label>
          )}
          {visible && !taskMail && agent && desk.extensionHost && <ExtensionCommands key={`plugins:${key}`}
            path={extensionPath} version={desk.extensionCatalog} agent={agent} presetId={draft.presetId}
            status={topic ? topic.extensionStatus : draft.extension?.status} flags={topic ? topic.extensionFlags : draft.extension?.flags}
            disabled={savingTopic || draft.sending || draft.extension?.running} runDraft={runDraft}/>}
          {topicError && topic?.id === topicError.topic && <div role="alert">{topicError.message}</div>}
          <ReadingPane key={key} current={current}>
            {current && !taskMail && !agent && <p className="mail-scope"><LockKeyhole /> 成员已删除，对话仅供查看。</p>}
            {!taskMail && agent && (
              <p className="mail-scope"><LockKeyhole /> 直接提问，或请成员按名称、编号查找和处理工作。</p>
            )}
            {current && (
              <Thread
                desk={desk}
                refresh={refresh}
                current={current}
                origin={source}
                index={index}
                reload={reload}
                select={select}
                reply={agent && !unavailable ? reply : undefined}
                focus={!draft.text && !draft.sending ? id => { write({ ...draft, text: `工作 #${id} 的进度` }); focusEditor() } : undefined}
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
                    <div className="mail-caption"><h3>最近话题</h3></div>
                    <Topics desk={desk} topics={topics} select={select} />
                  </>
                )}
              </>
            )}
            {chat.kind === 'person' && !agent && <p className="mail-empty">找不到这位同事。</p>}
            {chat.kind === 'thread' && !current && (
              <p className="mail-empty">{letters ? '找不到这封信。' : '正在读取对话…'}</p>
            )}
          </ReadingPane>
          {unavailable ? <div role="alert">{unavailable}</div> : agent && inquiry?.answer && (
            <form className="mail-composer" onSubmit={e => { e.preventDefault(); void send(agent.id) }}>
              <div className="mail-editor">
                <textarea aria-label="追问内容" placeholder="继续追问这份成果，不安排修改" rows={2} required
                  value={draft.text} disabled={draft.sending} onChange={e => write({ text: e.target.value })} />
              </div>
              <Activation model={selected(agent)?.model ?? agent} prior lab={desk.lab} />
              {draft.error && <div role="alert">{draft.error}</div>}
              <button className="primary mail-send" disabled={draft.sending || !draft.text.trim()}><Send /> 发送追问</button>
            </form>
          )}
          {agent && (chat.kind === 'person' || (current?.answer && !taskMail)) && (
            <Composer
              key={`composer:${key}`}
              agent={agent}
              prior={current}
              lab={desk.lab}
              fast={canFast ? { enabled: fastEnabled, toggle: () => void saveTopic({ codexFast: !fastEnabled }) } : undefined}
              draft={savingTopic ? { ...draft, sending: true } : draft}
              write={next => write({ ...next, handoffRevision: draft.text ? draft.handoffRevision :
                current?.handoff?.status === 'pending' ? current.handoff.revision : undefined })}
              send={() => void send(agent.id)}
            />
          )}
          {current?.status === 'queued' && !taskMail && agent && (
            <div className="mail-pending">
              <strong>{action && !action.error ? '正在发送…' : '消息已保存，尚未处理。'}</strong>
              {release ? <ReleaseHint command={release}/> : <Activation model={current} prior={current.replyTo !== null} lab={desk.lab} />}
              {action?.error && <div role="alert">{action.error}</div>}
              <button disabled={savingTopic || (!!action && !action.error)} onClick={() => act(current, 'wake')}>
                <Send /> {release ? '确认上线' : '继续发送'}
              </button>
            </div>
          )}
          {current && (approvals.length > 0 || (current.status === 'running' && !taskMail)) && (
            <div className="mail-pending">
              {approvals.map(item => <ApprovalRequest key={item.id} item={item} refresh={refresh} />)}
              {action?.error && <div role="alert">{action.error}</div>}
              {!taskMail && <button disabled={!!action && !action.error} onClick={() => act(current, 'stop')}>
                <Square /> 停止回复
              </button>}
            </div>
          )}
        </>
      )}
    </div>
  )
}
