import { useLayoutEffect, useRef, useState } from 'react'
import type { Mail, MailContext } from '../src/mail.ts'
import { addressedRelease } from '../src/release-command.ts'
import { handoffCommand } from '../src/handoff-command.ts'
import { Modal } from './forms.tsx'
import { sendMail, subject } from './MailAttachments.tsx'

const prefix = `sb-draft:mail:${encodeURIComponent(location.pathname)}:`

type TextDrafts = Record<string, { text: string }>

export function readMailDrafts(): TextDrafts {
  const drafts: TextDrafts = {}
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)!
      if (!key.startsWith(prefix)) continue
      const id = key.slice(prefix.length)
      const text = localStorage.getItem(key)
      if (/^(thread|person):\d+$/.test(id) && text) drafts[id] = { text }
    }
  } catch { /* Storage can be unavailable in private browsing. */ }
  return drafts
}

export function useSaveMailDrafts(drafts: TextDrafts) {
  const previous = useRef(drafts)
  useLayoutEffect(() => {
    for (const [id, { text }] of Object.entries(drafts)) {
      if (previous.current[id]?.text === text) continue
      try {
        if (text) localStorage.setItem(prefix + id, text)
        else localStorage.removeItem(prefix + id)
      } catch { /* Keep the in-memory draft when storage is full. */ }
    }
    previous.current = drafts
  }, [drafts])
}

type Part = 'question' | 'answer'
type Message = { mail: Mail; part: Part; excerpt?: string }
export type HistoryTarget = { id: number; part: Part; query: string }
export type HistoryStart = { kind: 'menu'; message: Message } | { kind: 'search' } | { kind: 'other' }
type Screen = HistoryStart | { kind: 'quote' | 'side'; message: Message } | { kind: 'edit'; mail: Mail }

const titles = { menu: '消息操作', search: '搜索历史', other: '引用其他话题', quote: '引用消息', side: '发起侧聊', edit: '编辑并另发' }

function author({ mail, part }: Message) {
  return part === 'question' ? mail.fromName : mail.toName
}

function reference(message: Message, start: number, excerpt: string, side: boolean): MailContext {
  const { mail, part } = message
  if (!side) {
    // A rendered Markdown selection may not correspond to a unique range in the raw reply.
    if (message.excerpt) {
      const offset = mail[part]!.indexOf(message.excerpt)
      if (offset < 0 || offset !== mail[part]!.lastIndexOf(message.excerpt)) return { references: [{ kind: 'clip', excerpt }] }
      start += offset
    }
    return { references: [{ kind: 'message', mailId: mail.id, part, start, excerpt }] }
  }
  const source = `侧聊来自 #${mail.id} · ${author(message)} · ${part === 'question' ? '问题' : '回复'}`
  return { selection: { section: 'overview', sourceLabel: source.slice(0, 120).toWellFormed(), excerpt } }
}

export function sideOrigin(root: Mail) {
  const match = root.context?.selection?.sourceLabel.match(/^侧聊来自 #(\d+) · /)
  return match && Number(match[1])
}

// Locate rendered text without replacing Markdown nodes or changing the browser selection.
export function locateMessage(viewport: HTMLElement, target: HistoryTarget) {
  const body = viewport.querySelector<HTMLElement>(`.mail-${target.part}[data-mail-id="${target.id}"]`)
  if (!body) return
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  let node
  while ((node = walker.nextNode())) {
    const offset = node.textContent!.toLowerCase().indexOf(target.query)
    if (offset < 0) continue
    const range = new Range()
    range.setStart(node, offset)
    range.setEnd(node, Math.min(offset + target.query.length, node.textContent!.length))
    viewport.scrollTop += range.getBoundingClientRect().top - viewport.getBoundingClientRect().top - viewport.clientHeight / 3
    if (target.query) CSS.highlights?.set('mail-hit', new Highlight(range))
    return () => { CSS.highlights?.delete('mail-hit') }
  }
  body.scrollIntoView({ block: 'start' })
}

function Results({ letters, pick }: { letters: Mail[]; pick: (message: Message, query: string) => void }) {
  const [search, setSearch] = useState('')
  const [limit, setLimit] = useState(50)
  const query = search.trim().toLowerCase()
  const results = []
  for (const mail of letters) {
    for (const part of ['question', 'answer'] as const) {
      const text = mail[part]
      if (!text) continue
      const pos = query ? text.toLowerCase().indexOf(query) : 0
      if (pos < 0) continue
      const message = { mail, part }
      results.push(<button type="button" key={mail.id + part} onClick={() => pick(message, query)}>
        <small>{mail.toName} · #{mail.id} · {author(message)}{part === 'question' ? '提问' : '回复'}</small>
        <span>{pos > 20 && '…'}{text.slice(Math.max(0, pos - 20), pos)}<mark>{text.slice(pos, pos + query.length)}</mark>{text.slice(pos + query.length, pos + query.length + 64)}</span>
      </button>)
    }
    if (results.length > limit) break
  }
  return <>
    <input data-initial-focus type="search" aria-label="查找消息" placeholder="查找问题或回复" value={search} onChange={e => { setSearch(e.target.value); setLimit(50) }} />
    <div className="mail-history-results" key={query}>
      {results.length ? results.slice(0, limit) : '没有匹配的消息。'}
      {results.length > limit && <button onClick={() => setLimit(limit + 50)}>更早的消息</button>}
    </div>
  </>
}

function Excerpt({ message, choose }: { message: Message; choose: (start: number, text: string) => void }) {
  const text = message.excerpt ?? message.mail[message.part]!
  const [{ start, excerpt }, setExcerpt] = useState({ start: text.length - text.trimStart().length, excerpt: text.trim() })
  const field = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const input = field.current!
    function select() {
      const { selectionStart, selectionEnd } = input
      const from = selectionStart === selectionEnd ? 0 : selectionStart
      const selected = selectionStart === selectionEnd ? text : text.slice(from, selectionEnd)
      setExcerpt({ start: from + selected.length - selected.trimStart().length, excerpt: selected.trim() })
    }
    input.addEventListener('select', select)
    input.addEventListener('selectionchange', select)
    return () => {
      input.removeEventListener('select', select)
      input.removeEventListener('selectionchange', select)
    }
  }, [text])
  return <>
    <small>#{message.mail.id} · {author(message)}。选取要引用的文字，未选时引用全文。</small>
    <textarea ref={field} aria-label="选择引用片段" rows={5} readOnly value={text} />
    <button type="button" disabled={!excerpt || excerpt.length > 600} onPointerDown={e => e.preventDefault()} onClick={() => choose(start, excerpt)}>
      {excerpt.length > 600 ? '请缩短选段' : '使用这段引用'} · {excerpt.length}/600
    </button>
  </>
}

type Props = {
  start: HistoryStart
  turns: Mail[]
  others: Mail[]
  lab: boolean
  canQuote: boolean
  quote: (context: MailContext) => void
  locate: (target: HistoryTarget) => void
  sent: (mail: Mail) => void
  close: () => void
}

export function MailHistory({ start, turns, others, lab, canQuote, quote, locate, sent, close }: Props) {
  const [screen, show] = useState<Screen>(start)
  const [text, change] = useState('')
  const [context, setContext] = useState<MailContext>()
  const [busy, sending] = useState(false)
  const [error, fail] = useState('')
  const request = useRef<string | undefined>(undefined)
  const command = (value: string) => !!(addressedRelease(value) || handoffCommand(value))
  async function submit(mail: Mail, question: string, side = false) {
    if (busy || !question.trim() || command(question)) return
    sending(true)
    fail('')
    try {
      const result = await sendMail({ requestId: request.current ??= crypto.randomUUID(), agentId: mail.agentId,
        presetId: mail.presetId ?? undefined, question, replyTo: side ? undefined : mail.replyTo ?? undefined,
        context: side ? context : mail.context,
        confirmTools: side || !mail.replyTo ? !!turns.at(-1)?.confirmTools : undefined,
        codexFast: side || !mail.replyTo ? !!turns.at(-1)?.codexFast : undefined })
      sent(result)
    } catch (e) { fail(String(e)); sending(false) }
  }
  function content() {
    if (screen.kind === 'search' || screen.kind === 'other') {
      const search = screen.kind === 'search'
      return <Results letters={search ? turns : others} pick={(message, query) => {
        if (search) locate({ id: message.mail.id, part: message.part, query })
        else show({ kind: 'quote', message })
      }} />
    }
    if (screen.kind === 'menu') {
      const { message } = screen
      const { mail } = message
      const regenerate = !!mail.sessionId && !!mail.question && !mail.attachments?.length && !command(mail.question)
      return <>
        <small className="mail-cut">#{mail.id} · {subject(mail)}</small>
        <button disabled={busy} onClick={() => { change(mail.question); show({ kind: 'edit', mail }); request.current = undefined }}>编辑并另发</button>
        {regenerate && <button disabled={busy} onClick={() => void submit(mail, mail.question)}>重新生成</button>}
        {canQuote && <>
          <button disabled={busy} onClick={() => show({ kind: 'quote', message })}>{message.excerpt ? '引用选中内容' : '引用回复'}</button>
          {mail.question && <button disabled={busy} onClick={() => show({ kind: 'quote', message: { mail, part: 'question' } })}>引用问题</button>}
          <button disabled={busy} onClick={() => show({ kind: 'other' })}>引用其他话题</button>
        </>}
        <button disabled={busy} onClick={() => { show({ kind: 'side', message }); request.current = undefined }}>发起侧聊</button>
        <button disabled={busy} onClick={() => show({ kind: 'search' })}>搜索历史</button>
        {regenerate && <small>重新生成会将原问题另发给 {mail.toName}，保留原回复。{lab ? '模拟演练。' : '可能产生费用。'}</small>}
      </>
    }
    if (screen.kind === 'quote' || screen.kind === 'side' && !context) {
      const side = screen.kind === 'side'
      const message = screen.message
      return <Excerpt message={message} choose={(start, excerpt) => {
        const ref = reference(message, start, excerpt, side)
        if (side) setContext(ref)
        else quote(ref)
      }} />
    }
    const side = screen.kind === 'side'
    const mail = screen.kind === 'edit' ? screen.mail : screen.message.mail
    const ref = side ? context : mail.context
    return <form onSubmit={e => { e.preventDefault(); void submit(mail, text, side) }}>
      <small>{side ? '与同一成员另开话题，只带以下引文。' : mail.replyTo ? '从原问题的上一轮另开分支，原记录不变。' : '另起话题，原记录不变。'}
        {!side && !!mail.attachments?.length && '不重发附件。'}{lab ? '模拟演练。' : '可能产生费用。'}</small>
      {ref && <blockquote>{ref.taskId && `工作 #${ref.taskId} `}{ref.selection?.excerpt ?? ref.references?.map(r => r.excerpt).join('\n')}</blockquote>}
      <textarea aria-label={side ? '侧聊内容' : '编辑原问题'} rows={5} value={text} disabled={busy}
        onChange={e => { request.current = undefined; change(e.target.value); fail('') }} />
      {command(text) && <small role="alert">上线或交办指令请在原对话中单独发送。</small>}
      <button className="primary" disabled={busy || !text.trim() || command(text)}>{side ? '发送侧聊' : '另发给' + mail.toName}</button>
    </form>
  }
  return <Modal title={titles[screen.kind]} close={close}>
    <div className="mail-history">{content()}{error && <div role="alert">{error}</div>}</div>
  </Modal>
}
