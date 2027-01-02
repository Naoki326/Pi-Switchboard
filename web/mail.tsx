import { type ReactNode, type RefObject, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown, ArrowLeft, ArrowUpRight, Ellipsis, LockKeyhole, Plus, Quote, Reply, Search, Send, Square, X,
} from 'lucide-react'
import type { Mail, MailContext } from '../src/mail.ts'
import { DraftAnchor, SentAnchor, workContext } from './MailContext.tsx'
import { appendContext, draggedContext, ReferenceLinks, ReferencePicker, visibleDocument } from './References.tsx'
import { MailHistory, locateMessage, readMailDrafts, sideOrigin, useSaveMailDrafts, type HistoryStart, type HistoryTarget } from './MailHistory.tsx'
import { AttachButton, DraftFiles, SentFiles, sendMail, subject } from './MailAttachments.tsx'
import { HandoffCard } from './HandoffCard.tsx'
import { handoffCommand } from '../src/handoff-command.ts'
import { addressedRelease } from '../src/release-command.ts'
import { MailWork } from './MailWork.tsx'
import { MailDispositions } from './MailDispositions.tsx'
import type { Agent, Desk, Model } from '../src/model.ts'
import { PresetPicker } from './selection.tsx'
import { selected } from '../src/choices.ts'
import { Avatar } from './avatar.tsx'
import { ApprovalRequest } from './ApprovalRequest.tsx'
import { api, FastButton } from './forms.tsx'
import { pollWhileVisible, readSnapshot } from './snapshot.ts'
import { ExtensionCommands, type DraftOperation, type ExtensionResult } from './ExtensionCommands.tsx'
import { Formatted } from './history.tsx'
import { Execution, executionError, Guide, TurnPicker, type TurnOptions } from './Execution.tsx'
import { ProjectQuote } from './ProjectQuote.tsx'
import { OpenSharedWork, Share } from './share.tsx'
import { deliveryFacts, isStage } from '../src/delivery-facts.ts'
import { attempt, deliveries, deliveryLabel, investmentNote, mailLabel, taskLink, time, waitingForModel } from './work.ts'
import './mail.css'

export type Chat = { kind: 'people' } | { kind: 'person'; id: number } | { kind: 'thread'; id: number }

type Props = {
  desk: Desk
  refresh: () => Promise<void>
  mail: ReturnType<typeof useMail>
  chat: Chat
  select: (chat: Chat) => void
  full: boolean
  context?: MailContext
  currentTaskId?: number
}

export function useMail() {
  const [letters, setLetters] = useState<Mail[]>()
  const [offline, setOffline] = useState(false)
  const [revision, revise] = useState(0)
  const snapshot = useRef<{ etag: string | null; running: boolean }>(undefined)
  useEffect(() => {
    let active = true
    const stop = pollWhileVisible(async () => {
      try {
        const latest = await readSnapshot<Mail[]>('/mail', snapshot.current?.etag)
        if (active && latest) {
          setLetters(latest.data)
          snapshot.current = { etag: latest.etag, running: latest.data.some(m => m.status === 'running') }
        }
        if (active) setOffline(false)
        return snapshot.current?.running ? 750 : 4000
      } catch {
        if (active) setOffline(true)
        return 4000
      }
    })
    return () => {
      active = false
      stop()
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
  const members = new Map<number, Mail[]>()
  const frequency = new Map<number, number>()
  for (const m of letters) {
    const root = roots.get(m.id)!
    if (!topics.has(root)) {
      topics.set(root, m)
      members.set(root.id, [])
    }
    members.get(root.id)!.push(m)
    if (m.taskId === null) frequency.set(m.agentId, (frequency.get(m.agentId) ?? 0) + 1)
  }
  return { byId, children, roots, members, frequency, topics: [...topics] }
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
        <small>{last.toName} · {mailLabel(last)}</small>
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
  return <time dateTime={iso} title={'记录于 ' + time(iso)}>{label}</time>
}

function Match({ text, query }: { text: string; query: string }) {
  const start = query ? text.toLowerCase().indexOf(query) : -1
  if (start < 0) return text.length > 68 ? text.slice(0, 68) + '…' : text
  const before = Array.from(text.slice(0, start))
  return (
    <>
      {before.length > 4 && '…'}{before.slice(-4).join('')}
      <mark>{text.slice(start, start + query.length)}</mark>{text.slice(start + query.length, start + query.length + 46)}
      {text.length > start + query.length + 46 && '…'}
    </>
  )
}

function MailState({ desk, mail }: { desk: Desk; mail: Mail }) {
  const waiting = desk.approvals?.some(item => item.mailId === mail.id)
  return <small role="status" data-state={waiting ? 'approval' : waitingForModel(mail) ? 'queued' : mail.status}>
    {waiting ? '等待你确认' : mailLabel(mail)}
  </small>
}

function taskTopic(mail: Mail) {
  return `${mail.fromId === null ? '成果追问' : '任务咨询'} #${mail.taskId}`
}

function hasDraft(draft?: Draft) {
  return !!(draft?.text.trim() || draft?.files?.length || draft?.context?.selection || draft?.context?.references)
}

const filters = ['全部', '独立咨询', '工作关联', '待确认与草稿'] as const
type Filter = typeof filters[number]

type Directory = Pick<Props, 'desk'> & {
  select: (chat: Chat, match?: HistoryTarget) => void
  index: ReturnType<typeof indexMail>
  drafts: Record<string, Draft>
}

function Topics({ desk, topics, select, index, drafts, active, query = '', filter = '全部' }: Directory & {
  topics: [Mail, Mail][]; active?: number; query?: string; filter?: Filter
}) {
  const matches = (text?: string | null) => !!text?.toLowerCase().includes(query)
  const rows = topics.map(([first, last]) => {
    const turns = index.members.get(first.id)!
    const reference = turns.find(m => m.context?.taskId)?.context?.taskId
    if (filter === '独立咨询' && first.taskId !== null || filter === '工作关联' && !first.taskId && !reference) return null
    const pending = turns.find(m => m.handoff?.status === 'pending')
    const draft = turns.find(m => hasDraft(drafts[`thread:${m.id}`]))
    if (filter === '待确认与草稿' && !pending && !draft) return null
    const agent = desk.agents.find(a => a.id === first.agentId)
    let target = draft ?? pending ?? last
    let preview = target.answer || subject(target)
    let match: HistoryTarget | undefined
    if (query) {
      const hit = turns.find(m => {
        const workId = m.taskId ?? m.context?.taskId
        const text = [m.question, m.answer, ...m.attachments?.map(f => f.name) ?? [], m.context?.selection?.excerpt,
          ...m.context?.references?.map(r => r.excerpt) ?? [], ...m.citations?.map(r => r.excerpt) ?? [],
          workId ? `工作 #${workId}` : undefined].find(matches)
        if (text) preview = text
        return !!text
      })
      if (hit) {
        target = hit
        if (preview === hit.question || preview === hit.answer) {
          match = { id: hit.id, part: preview === hit.question ? 'question' : 'answer', query }
        }
      } else if (matches(agent?.role)) preview = agent!.role
      else if (![first.fromName, first.toName, agent?.name].some(matches)) return null
    }
    return <button type="button" className="mail-topic" key={first.id} aria-current={active === first.id}
      onClick={() => select({ kind: 'thread', id: target.id }, match)}>
      <span className="mail-line">
        <span className="mail-cut">
          {first.taskId !== null && <><Match text={first.fromName} query={query} /> → </>}
          <Match text={first.toName} query={query} />
        </span>
        <SentAt iso={last.createdAt} compact />
      </span>
      <strong className="mail-cut mail-subject"><Match text={subject(first)} query={query} /></strong>
      <span className="mail-tags">
        <small className="mail-tag" data-work={first.taskId !== null}>{first.taskId === null ? '独立咨询' : taskTopic(first)}</small>
        {reference && <small className="mail-tag">参考 #{reference}</small>}
        {pending && <small className="mail-confirm">待确认交办</small>}
        {draft && <small className="mail-draft">草稿</small>}
        <MailState desk={desk} mail={last} />
      </span>
      {preview !== subject(first) && <span className="mail-preview"><Match text={preview} query={query} /></span>}
    </button>
  })
  return rows.some(Boolean) ? rows : <p className="mail-empty">未找到匹配的会话、正文或附件。</p>
}

type Draft = {
  text: string
  pluginWritten?: boolean
  turn?: TurnOptions
  // Undefined follows the page. Null means the user explicitly cleared this draft's sources.
  context?: MailContext | null
  dismissedTaskId?: number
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

function Inbox({ desk, mail, select, locate, index, drafts, chat, shown }: Directory & Pick<Props, 'mail' | 'chat'> & {
  shown: boolean; locate: (hit: HistoryTarget) => void
}) {
  const [search, setSearch] = useState('')
  const opened = useRef(new Set<number>())
  const [filter, setFilter] = useState<Filter>('全部')
  const list = useRef<HTMLDivElement>(null)
  const offset = useRef(0)
  function changeSearch(value: string) {
    offset.current = 0
    opened.current.clear()
    setSearch(value)
  }
  useLayoutEffect(() => {
    if (shown && list.current) list.current.scrollTop = offset.current
  }, [shown])
  const searchBox = useRef<HTMLInputElement>(null)
  const [expanded, expand] = useState(false)
  const query = search.trim().toLowerCase()
  if (!shown) return null
  const active = chat.kind === 'thread' ? index.roots.get(chat.id) : undefined
  const people = new Set<number>()
  for (const m of mail.letters ?? []) if (hasDraft(drafts[`thread:${m.id}`])) people.add(m.agentId)
  const contacts = desk.agents
    .filter(a => (!query || `${a.name} ${a.role}`.toLowerCase().includes(query)) &&
      (filter !== '待确认与草稿' || people.has(a.id) || hasDraft(drafts[`person:${a.id}`])))
    .sort((a, b) => (index.frequency.get(b.id) ?? 0) - (index.frequency.get(a.id) ?? 0))
  return (
    <div className="mail-dir" aria-label="信箱目录">
      <div className="mail-dir-head">
      <div className="mail-search">
        <input
          ref={searchBox}
          type="search"
          aria-label="搜索对话"
          placeholder="搜索姓名、职责、正文、附件名…"
          value={search}
          onChange={e => changeSearch(e.target.value)}
        />
        {search && (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => {
              changeSearch('')
              searchBox.current?.focus()
            }}
          >
            <X />
          </button>
        )}
      </div>
        {!!contacts.length && <div className="mail-contacts" aria-label="常用联系人">
          {contacts.slice(0, expanded ? contacts.length : 4).map(a => (
            <button className="mail-person" key={a.id} aria-label={'找' + a.name + '聊聊'}
              aria-pressed={(chat.kind === 'person' ? chat.id : active?.agentId) === a.id}
              title={`${a.name} · ${a.role}`} onClick={() => select({ kind: 'person', id: a.id })}>
              <span className="mail-cut"><Match text={a.name} query={query} /></span>
              {query && a.role.toLowerCase().includes(query) && <small className="mail-cut"><Match text={a.role} query={query} /></small>}
              {(people.has(a.id) || hasDraft(drafts[`person:${a.id}`])) && <small className="mail-draft">草稿</small>}
            </button>
          ))}
          {contacts.length > 4 && <button aria-expanded={expanded} onClick={() => expand(!expanded)}>
            {expanded ? '收起' : `＋更多(${contacts.length - 4})`}
          </button>}
        </div>}
        <div className="mail-filters">
          {filters.map(f => <button key={f} aria-pressed={filter === f} onClick={() => { offset.current = 0; setFilter(f) }}>{f}</button>)}
        </div>
      </div>
      <div className="mail-scroll mail-inbox" key={filter + query} ref={list} onScroll={e => { offset.current = e.currentTarget.scrollTop }}>
        {!mail.letters ? <p className="mail-empty">正在读取对话…</p> :
          <Topics desk={desk} topics={index.topics} index={index} drafts={drafts} active={active?.id} query={query} filter={filter}
            select={(next, match) => {
              // 同一搜索结果只定位一次，保留筛选切回时恢复阅读位置。
              if (match && !opened.current.has(match.id)) {
                opened.current.add(match.id)
                locate(match)
              }
              select(next)
            }} />}
      </div>
    </div>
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

function commandOnly(draft: Draft) {
  return !!(addressedRelease(draft.text) || (draft.handoffRevision && handoffCommand(draft.text)))
}

function Composer({
  desk,
  agent,
  prior,
  lab,
  fast,
  work,
  letters,
  draft,
  write,
  send,
}: {
  desk: Desk
  agent: Agent
  prior?: Mail
  lab: boolean
  fast?: { enabled: boolean; toggle: () => void }
  work?: MailContext
  letters: Mail[]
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
  const insert = (context: MailContext) => update({ context: appendContext(draft.context, context) })
  const separate = (files.length || draft.context?.selection || draft.context?.references) && commandOnly(draft)
  const disabled = !!(draft.sending || draft.extension?.running || (!draft.text.trim() && !files.length) || blocked || separate)
  const confirmationHint = blocked || (confirm === 'cancel' ? '取消交办，未建档。'
    : confirm === 'record' ? '仅建档，不启动。'
    : `发送后由${card?.owner}按「${card?.preset}」自主推进，${lab ? '模拟演练，不计费' : '可能多次计费'}。`)
  return (
    <form
      className="mail-composer" data-empty={!hasDraft(draft) && !draft.context && !draft.error} data-pending-handoff={card?.status === 'pending'} data-dragging={dragging}
      onPaste={e => {
        if (!e.clipboardData.files.length) return
        e.preventDefault()
        add(e.clipboardData.files)
      }}
      onDragOver={e => {
        if (e.dataTransfer.types.includes('Files') || draggedContext(e)) { e.preventDefault(); drag(true) }
      }}
      onDragLeave={e => { if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) drag(false) }}
      onDrop={e => {
        const source = draggedContext(e)
        if (!source && !e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        drag(false)
        if (source && !draft.sending) {
          e.dataTransfer.dropEffect = 'copy'
          insert(source)
        } else add(e.dataTransfer.files)
      }}
      onSubmit={(e) => {
        e.preventDefault()
        if (!disabled) send()
      }}
    >
      {draft.context && <DraftAnchor desk={desk} context={draft.context}
        change={context => {
          if (draft.sending) return
          const dismissedTaskId = context ? undefined : draft.context?.taskId
          update({ context: context ?? (dismissedTaskId ? undefined : null), dismissedTaskId })
        }} />}
      {!confirm && !command && !draft.sending && <ReferencePicker desk={desk} letters={letters} add={insert}/>}
      {!confirm && <PresetPicker agent={agent} value={draft.presetId} disabled={draft.sending}
        change={presetId => update({ presetId })}/>}
      <div className="mail-editor">
        {prior && (
          <small className="mail-cut mail-replying" title={subject(prior)}>
            <Reply /> 追问 {agent.name} · {subject(prior)}
          </small>
        )}
        {!!files.length && <DraftFiles files={files} disabled={!!draft.sending} change={files => update({ files })}/>}
        {draft.pluginWritten && !draft.sending && !draft.error && (
          <small className="mail-plugin-draft" role="status">插件已写入草稿，尚未发送。可继续编辑。</small>
        )}
        <textarea
          aria-label="对话内容"
          title={command ? '请点击「确认上线」' : 'Enter 发送，Shift + Enter 换行'}
          enterKeyHint={command ? 'enter' : 'send'}
          rows={2}
          required={!files.length}
          value={draft.text}
          disabled={draft.sending}
          placeholder={prior ? '继续提问、引用所见或交代多件事…' : `和${agent.name}聊点什么？`}
          onKeyDown={e => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || command) return
            e.preventDefault()
            if (!disabled && !e.repeat) e.currentTarget.form?.requestSubmit()
          }}
          onChange={(e) => update({ text: e.target.value, pluginWritten: false })}
        />
      </div>
      <div className="mail-hint">
        {separate ? <small role="alert">{draft.context?.selection || draft.context?.references ? '选区摘录请与上线或交办确认分开发送。' : '附件请与上线或交办确认分开发送。'}</small>
          : files.length ? <small className="mail-cost">图片随消息发给模型，文本按需读取，其他格式仅供下载。{lab ? '模拟演练，不计费。' : '可能产生费用。'}</small>
          : confirm ? <small className="mail-cost"><strong>{confirmationHint}</strong></small>
          : command ? <ReleaseHint command={command}/>
          : <Activation model={draft.turn?.model ?? selected(agent, draft.presetId)?.model ?? agent} prior={!!prior} lab={lab} />}
      </div>
      {draft.error && <div role="alert">{draft.error}</div>}
      <div className="mail-send-row">
        <AttachButton disabled={!!draft.sending} add={add}/>
        {!confirm && !command && !draft.sending && <>
          <ProjectQuote desk={desk} insert={insert}/>
          <TurnPicker value={draft.turn} change={turn => update({ turn })}/>
        </>}
        {work?.taskId && !draft.context && <button type="button" disabled={draft.sending}
          onClick={() => update({ context: { taskId: work.taskId, runId: work.runId }, dismissedTaskId: undefined })}>
          ＋ #{work.taskId}
        </button>}
        {fast && <FastButton {...fast} disabled={draft.sending}/>}
        <button className="primary mail-send" type="submit" disabled={disabled}>
          <Send /> {draft.sending && files.length ? '发送中…' : command ? '确认上线' : '发送'}
        </button>
      </div>
    </form>
  )
}

type Action = { command: 'wake' | 'stop'; error?: string }

type Positions = Map<number, { top: number; following: boolean }>

function ReadingPane({ current, positions, newReceipt, target, children }: {
  current?: Mail; positions: Positions; newReceipt: RefObject<number | undefined>; target?: HistoryTarget; children: ReactNode
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const [away, setAway] = useState(false)
  const hasWork = current?.dispositions?.some(receipt => receipt.taskId)

  useLayoutEffect(() => {
    if (!current) return
    const scroll = viewport.current!
    const id = current.id
    const saved = positions.get(id)
    const isReply = current.replyTo !== null
    let opened = false
    let following = false
    let clearHighlight: (() => void) | undefined
    function track() {
      if (!scroll.clientHeight) return
      const distance = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop
      following = distance <= 12
      positions.set(id, { top: scroll.scrollTop, following })
      setAway(distance > 80)
    }
    function onScroll() {
      // 重排时 scroll 可能早于 ResizeObserver。贴底后只有上翻才退出跟随。
      const last = positions.get(id)
      if (last?.following && scroll.scrollTop >= last.top) return
      track()
    }
    function layout() {
      if (!scroll.clientHeight) return
      const receipt = newReceipt.current === undefined ? null
        : scroll.querySelector(`[data-receipt="${newReceipt.current}"]`)
      if (receipt) {
        newReceipt.current = undefined
        receipt.scrollIntoView({ block: 'nearest' })
      } else if (!opened) {
        // 打开原信先读本轮开头；收起的侧栏等重新可见后再定位。
        if (target && target.id === id) clearHighlight = locateMessage(scroll, target)
        else if (saved) scroll.scrollTop = saved.following ? scroll.scrollHeight : saved.top
        else if (hasWork || current?.handoff?.status === 'pending' || current?.status === 'running' || current?.status === 'queued') scroll.scrollTop = scroll.scrollHeight
        else if (isReply) {
          const turn = scroll.querySelector<HTMLElement>('.mail-turn:last-of-type')!
          scroll.scrollTop = turn.offsetTop
        }
      } else if (following) {
        // 只在原本贴底时跟随回信或输入区高度变化。翻阅旧信时不写入滚动位置。
        scroll.scrollTop = scroll.scrollHeight
      }
      opened = true
      track()
    }
    layout()
    const observer = new ResizeObserver(layout)
    observer.observe(scroll)
    observer.observe(content.current!)
    scroll.addEventListener('scroll', onScroll)
    return () => {
      clearHighlight?.()
      observer.disconnect()
      scroll.removeEventListener('scroll', onScroll)
    }
  }, [current?.id, current?.replyTo, hasWork, positions, newReceipt, target])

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

type Shared = { taskId: number; postId: number }

function Thread({
  desk,
  currentTaskId,
  receipts,
  record,
  refresh,
  current,
  origin,
  index,
  select,
  reload,
  reply,
  focus,
  history,
}: Pick<Props, 'desk' | 'refresh' | 'select' | 'currentTaskId'> & {
  receipts: Record<number, Shared[]>
  record: (id: number, result: Shared) => void
  current: Mail
  origin?: { href: string; goal: string }
  reload: () => void
  index: ReturnType<typeof indexMail>
  reply?: (m: Mail) => void
  focus?: (id: number) => void
  history?: (start: HistoryStart) => void
}) {
  const [sharing, share] = useState<{ mail: Mail; excerpt?: string }>()
  const open = useContext(OpenSharedWork)
  const [selection, highlight] = useState<{ id: number; excerpt: string }>()
  useEffect(() => {
    function selectedReply() {
      const range = window.getSelection()
      if (!range?.rangeCount || range.isCollapsed) return highlight(undefined)
      const node = range.getRangeAt(0).commonAncestorContainer
      const body = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('.mail-answer')
      const excerpt = range.toString().trim()
      highlight(body && excerpt ? { id: Number(body.dataset.mailId), excerpt } : undefined)
    }
    document.addEventListener('selectionchange', selectedReply)
    return () => document.removeEventListener('selectionchange', selectedReply)
  }, [])
  function beginShare(mail: Mail) {
    share({ mail, excerpt: selection?.id === mail.id ? selection.excerpt : undefined })
    window.getSelection()?.removeAllRanges()
    highlight(undefined)
  }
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
      {path.map(m => (
        <section key={m.id} className="mail-turn">
          <div className="mail-message" data-mine={m.fromId === null}>
            <div className="mail-body">
              <div className="mail-meta">
                <strong>{m.fromName}{m.replyTo !== null && ' · 追问'}</strong>
                <SentAt iso={m.createdAt} />
              </div>
              {m.context?.references ? <ReferenceLinks refs={m.context.references} mailId={m.id}/>
                : m.context && <SentAnchor desk={desk} context={m.context} />}
              {m.question && <p className="mail-question" data-mail-id={m.id}>{m.question}</p>}
              <SentFiles mail={m}/>
            </div>
          </div>
          <div className="mail-message">
            <div className="mail-body">
              <div className="mail-meta">
                <strong>{m.toName}</strong>
                <MailState desk={desk} mail={m} />
              </div>
              {!m.sessionId && m.work && !m.work.candidates && !!m.work.ids.length && <small>查询时的记录</small>}
              {m.recovery && <small className="mail-model">{m.recovery}</small>}
              {m.investment && <small className="mail-model">{investmentNote(m.investment)}</small>}
              {m.status === 'running' && <Execution kind="mail" id={m.id} lab={desk.lab} active modelQueued={m.modelQueued} onSettled={reload}/>}
              {m.answer && <div className="mail-answer" data-mail-id={m.id}>
                {m.sessionId ? <Formatted text={m.answer} /> : <p className="mail-record">{m.answer}</p>}
              </div>}
              {m.citations && <ReferenceLinks refs={m.citations} reply mailId={m.id}/>}
              <MailDispositions mail={m} tasks={desk.tasks}/>
              {(m === current ? refs : m.work?.receipts?.map(r => r.taskId) ?? []).map(id => {
                const work = desk.tasks.find(t => t.id === id)
                return work && <MailWork key={id} task={work} mail={m} desk={desk} sync={() => { reload(); void refresh() }}
                  onInquiry={id => { reload(); select({ kind: 'thread', id }) }}
                  active={!!reply && m === current && !index.children.has(m.id)} focus={focus && refs.length > 1 ? () => focus(id) : undefined}/>
              })}
              {m.error && <div role="alert">{executionError(m.error)}</div>}
              {m.status === 'succeeded' && !m.sessionId ? <small className="mail-model">工作台回执 · 未调用模型</small> : m.status !== 'queued' && (
                <small className="mail-model">{m.presetName && m.presetId !== 'base' && m.presetName + ' · '}{m.provider} / {m.model}{desk.lab && ' · 模拟演练'}</small>
              )}
              {m.sessionId && m.status !== 'running' && <Execution kind="mail" id={m.id} lab={desk.lab} active={false}
                compact={m.status === 'succeeded' && m.fromId === null}/>}
              {m.answer && (
                <div className="mail-tools">
                  <button className="mail-share" onPointerDown={e => e.preventDefault()} onClick={() => beginShare(m)}><Quote /> 带到工作</button>
                  {m.fromId === null && reply && <button aria-label="追问" onClick={() => reply(m)}><Reply /> 从此轮追问</button>}
                  {history && <button aria-label="消息操作" title="编辑、重新生成、引用或侧聊" onPointerDown={e => e.preventDefault()}
                    onClick={() => history({ kind: 'menu', message: { mail: m, part: 'answer', excerpt: selection?.id === m.id ? selection.excerpt : undefined } })}>
                    <Ellipsis />
                  </button>}
                </div>
              )}
              {receipts[m.id]?.map(({ taskId, postId }) => <div className="mail-receipt" data-receipt={postId} key={postId} role="status">
                <span>已摘录至工作 #{taskId} 共享黑板，未唤醒成员。</span>
                <button onClick={() => open(taskId, false, postId)}>查看工作黑板 ↗</button>
              </div>)}
            </div>
          </div>
          {m.handoff && <HandoffCard key={m.handoff.revision + m.handoff.status} mailId={m.id} card={m.handoff} agentId={m.agentId}
            desk={desk} active={!!reply && m === current} sync={() => { reload(); void refresh() }}/>}
          {m.handoff?.taskId && desk.approvals?.filter(item => item.mailId === m.id).map(item =>
            <ApprovalRequest key={item.id} item={item} refresh={refresh} />)}
        </section>
      ))}
      {selection && !sharing && <button className="mail-clip" onPointerDown={e => e.preventDefault()}
        onClick={() => { const mail = index.byId.get(selection.id); if (mail) beginShare(mail) }}>
        <Quote /> 摘录选中句到工作
      </button>}
      {sharing && <Share desk={desk} mail={sharing.mail} initialExcerpt={sharing.excerpt} preferredTaskId={currentTaskId}
        onShared={result => record(sharing.mail.id, result)} refresh={refresh} close={() => share(undefined)} />}
    </>
  )
}

export function Conversations({ desk, refresh, mail, chat, select, visible, full, context, currentTaskId, close }: Props & { visible: boolean; close: () => void }) {
  const { letters, offline, reload } = mail
  const index = useMemo(() => indexMail(letters ?? []), [letters])
  const [drafts, setDrafts] = useState<Record<string, Draft>>(readMailDrafts)
  useSaveMailDrafts(drafts)
  const [history, openHistory] = useState<HistoryStart>()
  const [target, locate] = useState<HistoryTarget>()
  const [actions, setActions] = useState<Record<number, Action | undefined>>({})
  const [receipt, setReceipt] = useState<Mail>()
  const [receipts, setReceipts] = useState<Record<number, Shared[]>>({})
  const [positions] = useState<{ wide: Positions; single: Positions }>(() => ({ wide: new Map(), single: new Map() }))
  const consumed = useRef<MailContext | undefined>(undefined)
  const [savingTopic, setSavingTopic] = useState(false)
  const [topicError, setTopicError] = useState<{ topic: number; message: string }>()
  const key = chat.kind === 'people' ? 'people' : `${chat.kind}:${chat.id}`
  const view = useRef(0)
  const historyOrigin = view.current
  const panel = useRef<HTMLDivElement>(null)
  const newReceipt = useRef<number | undefined>(undefined)
  const focusReply = useRef(false)
  function focusEditor() {
    panel.current?.querySelector<HTMLTextAreaElement>('.mail-composer textarea')?.focus({ preventScroll: true })
  }
  useLayoutEffect(() => {
    view.current++
    openHistory(undefined)
    if (chat.kind !== 'thread' || chat.id !== target?.id) locate(undefined)
    if (chat.kind === 'person' || focusReply.current) focusEditor()
    focusReply.current = false
  }, [key, visible])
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
  const retry = current && ['failed', 'stopped', 'interrupted'].includes(current.status) && current.fromId === null
  const prior = retry ? index.byId.get(current.replyTo ?? -1) : current
  const draft: Draft = { presetId: current?.presetId ?? undefined, context: retry ? current.context : undefined,
    ...(drafts[key] ?? { text: retry ? current.question : '' }) }
  const writable = visible && agent && !taskMail && (chat.kind === 'person' || current?.answer || retry)
  useLayoutEffect(() => {
    if (!visible || chat.kind === 'people') return
    if (!context) {
      if (writable && !retry && draft.context && !hasDraft(draft) && !draft.sending) {
        setDrafts(all => ({ ...all, [key]: { ...draft, context: undefined } }))
      }
      return
    }
    const selection = consumed.current !== context && (context.selection || context.references)
    consumed.current = context
    if (!writable || draft.sending || retry) return
    if (!selection && (chat.kind !== 'person' || !context.taskId || draft.context === null || draft.dismissedTaskId === context.taskId || hasDraft(draft))) return
    const incoming = selection || !context.taskId ? context : { taskId: context.taskId, runId: context.runId }
    if (!selection && draft.context?.taskId === incoming.taskId && draft.context?.runId === incoming.runId) return
    setDrafts(all => ({ ...all, [key]: { ...draft, context: appendContext(draft.context, incoming), dismissedTaskId: undefined, requestId: undefined } }))
  }, [visible, writable, context, key, chat.kind, draft, retry])
  const canFast = agent && desk.codexFastProviders?.includes((draft.turn?.model ?? selected(agent, draft.presetId)?.model ?? agent).provider)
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
    const task = desk.tasks.find(t => t.id === currentTaskId)
    const fixed = draft.context === null || draft.context?.references || draft.context?.selection || draft.requestId || retry
    const sendingContext = fixed ? draft.context : visibleDocument() ??
      (task && draft.context?.taskId === task.id ? workContext(task) : draft.context)
    write({ ...draft, context: sendingContext, requestId, sending: true })
    let sent: Mail
    try {
      if (inquiry) {
        const { id } = await api(`/tasks/${inquiry.taskId}/inquiry`, {
          requestId, runId: inquiry.runId, replyTo: prior?.id, question: draft.text, turn: draft.turn,
          anchor: retry ? inquiry.anchor : undefined,
        })
        write({ text: '' })
        reload()
        if (origin === view.current) select({ kind: 'thread', id })
        return
      }
      sent = await sendMail({ requestId, agentId, presetId: draft.presetId, question: draft.text, turn: draft.turn, replyTo: prior?.id,
        context: commandOnly(draft) ? undefined : sendingContext ?? undefined,
        codexFast: !prior && canFast ? (retry ? current.codexFast : draft.codexFast) : undefined,
        extensionDraft: current ? undefined : draft.extension?.id,
        handoffRevision: handoffCommand(draft.text) ? draft.handoffRevision : undefined,
        confirmTools: prior ? undefined : retry ? !!current.confirmTools : draft.confirmTools }, draft.files)
    } catch (e) {
      write({ ...draft, context: sendingContext, requestId, error: String(e) })
      return
    }
    write({ text: '' })
    receive(sent, origin)
  }

  function receive(sent: Mail, origin: number) {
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
      <ArrowLeft /> 信箱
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
          next.pluginWritten = !!next.text.trim()
          next.requestId = undefined
          next.error = undefined
        }
        return { ...all, [key]: next }
      })
    }
  }
  async function saveTopic(change: { codexFast: boolean }) {
    if (!topic) return write({ ...draft, ...change })
    setSavingTopic(true)
    setTopicError(undefined)
    try {
      await api(`/mail/${topic.id}/codex-fast`, change)
      reload()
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
  const turns = topic ? index.members.get(topic.id) ?? [] : []
  const sideFrom = topic && sideOrigin(topic)
  const sourceMail = sideFrom ? index.byId.get(sideFrom) : undefined
  const branches = turns.filter(m => !index.children.has(m.id) || hasDraft(drafts[`thread:${m.id}`])).toReversed()
  const versions = delivery?.submission?.versions
  const version = versions?.tree ?? versions?.document?.versionId
  useLayoutEffect(() => {
    if (full && visible && chat.kind === 'people' && !context && index.topics.length) {
      select({ kind: 'thread', id: index.topics[0][1].id })
    }
  }, [full, visible, chat.kind, index, context, select])
  return (
    <div className="mail-panel" data-full={full} ref={panel}>
      {offline && <div role="alert">对话未同步，正在重连。<button onClick={reload}>立即重连</button></div>}
      <div className="mail-columns">
      <Inbox desk={desk} mail={mail} index={index} drafts={drafts} select={select} locate={locate} chat={chat} shown={full || chat.kind === 'people'} />
      {chat.kind === 'people' ? full && <div className="mail-stage mail-empty">选择联系人或话题开始对话。</div> : (
        <div className="mail-stage">
          <div className="mail-heading">
            {!full && back}
            <h3 className="mail-cut">
              {taskMail && `${current.fromName} → `}
              {agent ? <a href={`#agents/${agent.id}`} title={agent.role}>{agent.name}{full && `（${agent.role}）`}</a> : current?.toName}
            </h3>
            {inquiry && source && task && delivery ? <small className="mail-inquiry-version">
              {isStage(delivery) ? `${attempt(task, delivery.id)}执行的阶段稿（有缺口）` : deliveryLabel(task, delivery.id)}
              {version && ` · ${version.slice(0, 8)}`}
              {!isStage(delivery) && deliveryFacts(task).latestDeliveryRunId !== delivery.id && ' · 历史旧版'}
              {' · '}<a href={source.href}>{inquiry.anchor ? '回到所读片段' : '回到原交付'}</a>
            </small>
              : <small className="mail-tag">{taskMail ? `${taskTopic(current)} · 只读` : '独立咨询'}</small>}
            {current && !taskMail && <button aria-label="搜索历史" title="搜索本话题的所有分支" onClick={() => openHistory({ kind: 'search' })}><Search /></button>}
            {chat.kind === 'person' && agent && !draft.sending && <button aria-label="引用其他话题" title="引用其他话题" onClick={() => openHistory({ kind: 'other' })}><Quote /></button>}
            {current && !taskMail && agent && <button onClick={() => select({ kind: 'person', id: current.agentId })}>
              <Plus />另起话题
            </button>}
            <button className="mail-close" aria-label="收起对话" onClick={close}><X /></button>
          </div>
          {!taskMail && agent && <div className="mail-settings">
            {!!topics.length && <select className="mail-picker" aria-label="切换最近话题"
              value={topics.find(([first]) => first.id === topic?.id)?.[1].id ?? ''}
              onChange={e => select({ kind: 'thread', id: Number(e.target.value) })}>
              <option value="" disabled>{topic ? subject(topic).slice(0, 32) : '最近话题'}</option>
              {topics.map(([first, last]) => <option key={first.id} value={last.id}>
                话题：{subject(first).slice(0, 32)} · {desk.approvals?.some(a => a.mailId === last.id) ? '等待你确认' : mailLabel(last)}
              </option>)}
            </select>}
          </div>}
          {current && branches.some(m => m.id !== current.id) && <div className="mail-branches">
            其他追问分支：{branches.map((m, i) => <button key={m.id} className="mail-branch" aria-pressed={m.id === current.id}
              onClick={() => select({ kind: 'thread', id: m.id })}>
              <span className="mail-cut">{i ? `分支 ${i + 1}` : '主线话题'} · {subject(m)}</span>
              {hasDraft(drafts[`thread:${m.id}`]) && <small className="mail-draft">草稿</small>}
            </button>)}
          </div>}
          {visible && !taskMail && agent && desk.extensionHost && <ExtensionCommands key={`plugins:${key}`}
            path={extensionPath} version={desk.extensionCatalog} agent={agent} presetId={draft.presetId}
            status={topic ? topic.extensionStatus : draft.extension?.status} flags={topic ? topic.extensionFlags : draft.extension?.flags}
            disabled={savingTopic || draft.sending || draft.extension?.running} runDraft={runDraft}/>}
          {topicError && topic?.id === topicError.topic && <div role="alert">{topicError.message}</div>}
          {sourceMail && sourceMail.taskId === null && sourceMail.agentId === current?.agentId &&
            <button className="mail-side-back" onClick={() => select({ kind: 'thread', id: sourceMail.id })}><ArrowLeft />侧聊 · 返回原话题</button>}
          {visible && history && <MailHistory start={history} turns={turns} lab={desk.lab}
            others={(letters ?? []).filter(m => m.taskId === null && m.fromId === null && index.roots.get(m.id)?.id !== topic?.id)}
            canQuote={!!writable && !draft.sending}
            close={() => openHistory(undefined)}
            locate={hit => {
              openHistory(undefined)
              locate(hit)
              select({ kind: 'thread', id: hit.id })
            }}
            quote={reference => {
              if (!writable || draft.sending) return
              write({ ...draft, context: appendContext(draft.context, reference), requestId: undefined, error: undefined })
              openHistory(undefined)
              requestAnimationFrame(focusEditor)
            }}
            sent={sent => {
              if (historyOrigin === view.current) openHistory(undefined)
              receive(sent, historyOrigin)
            }} />}
          <ReadingPane key={key} current={current} newReceipt={newReceipt} target={target} positions={full ? positions.wide : positions.single}>
            {current && !taskMail && !agent && <p className="mail-scope"><LockKeyhole /> 成员已删除，对话仅供查看。</p>}
            {retry && agent && <div className="mail-scope">
              {current.sessionId && !unavailable && <button disabled={draft.sending} onClick={async () => {
                const origin = view.current
                write({ ...draft, sending: true })
                try {
                  const next = await api(`/mail/${current.id}/continue`, {})
                  write({ ...draft, sending: false })
                  receive(next, origin)
                } catch (error) { write({ ...draft, sending: false, error: String(error) }) }
              }}>接着上次继续</button>}
              可编辑原问题后重新发送。{current.attachments?.length ? '重新发送请再次添加所需附件。' : ''}
            </div>}
            {current && (
              <Thread
                desk={desk}
                refresh={refresh}
                current={current}
                origin={source}
                currentTaskId={currentTaskId}
                receipts={receipts}
                record={(id, result) => {
                  newReceipt.current = result.postId
                  setReceipts(all => ({ ...all, [id]: [...all[id] ?? [], result] }))
                }}
                index={index}
                reload={reload}
                select={select}
                reply={agent && !unavailable ? reply : undefined}
                history={agent && !taskMail ? openHistory : undefined}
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
                {!full && topics.length > 0 && (
                  <>
                    <div className="mail-caption"><h3>最近话题</h3></div>
                    <Topics desk={desk} topics={topics} index={index} drafts={drafts} select={select} />
                  </>
                )}
              </>
            )}
            {chat.kind === 'person' && !agent && <p className="mail-empty">找不到这位同事。</p>}
            {chat.kind === 'thread' && !current && (
              <p className="mail-empty">{letters ? '找不到这封信。' : '正在读取对话…'}</p>
            )}
          </ReadingPane>
          {unavailable ? <div role="alert">{unavailable}</div> : agent && inquiry && (inquiry.answer || retry) && (
            <form className="mail-composer" onSubmit={e => { e.preventDefault(); void send(agent.id) }}>
              <div className="mail-editor">
                <textarea aria-label="追问内容" placeholder="继续追问这份成果，不安排修改" rows={2} required
                  value={draft.text} disabled={draft.sending} onChange={e => write({ ...draft, text: e.target.value, requestId: undefined })} />
              </div>
              <Activation model={draft.turn?.model ?? selected(agent)?.model ?? agent} prior lab={desk.lab} />
              <TurnPicker value={draft.turn} change={turn => write({ ...draft, turn, requestId: undefined })}/>
              {draft.error && <div role="alert">{draft.error}</div>}
              <button className="primary mail-send" disabled={draft.sending || !draft.text.trim()}><Send /> 发送追问</button>
            </form>
          )}
          {agent && (chat.kind === 'person' || ((current?.answer || retry) && !taskMail)) && (
            <Composer
              key={`composer:${key}`}
              desk={desk}
              agent={agent}
              prior={prior}
              lab={desk.lab}
              fast={canFast ? { enabled: fastEnabled, toggle: () => void saveTopic({ codexFast: !fastEnabled }) } : undefined}
              work={context}
              letters={letters ?? []}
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
          {current && (approvals.length > 0 || (current.status === 'running' && current.fromId === null)) && (
            <div className="mail-pending">
              {approvals.map(item => <ApprovalRequest key={item.id} item={item} refresh={refresh} />)}
              {action?.error && <div role="alert">{action.error}</div>}
              {current.fromId === null && <Guide key={current.id} kind="mail" id={current.id} modelQueued={current.modelQueued}/>}
              {current.fromId === null && <button disabled={!!action && !action.error} onClick={() => act(current, 'stop')}>
                <Square /> {waitingForModel(current) ? '取消排队' : '停止回复'}
              </button>}
            </div>
          )}
        </div>
      )}
      </div>
    </div>
  )
}
