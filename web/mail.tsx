import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ArrowUpRight, CornerDownRight, MessageCirclePlus, Plus, Quote, Reply, Square } from 'lucide-react'
import type { Mail } from '../src/mail.ts'
import type { Agent, Desk, Model } from '../src/model.ts'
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
  for (const m of letters) {
    const root = roots.get(m.id)!
    if (!topics.has(root)) topics.set(root, m)
  }
  return { byId, children, roots, topics: [...topics] }
}

function Topics({ topics, select }: Pick<Props, 'select'> & { topics: [Mail, Mail][] }) {
  return topics.map(([first, last]) => (
    <button type="button" className="mail-topic" key={first.id} onClick={() => select({ kind: 'thread', id: last.id })}>
      <span className="mail-line">
        <strong className="mail-cut">
          {first.taskId !== null && `${first.fromName} → `}
          {last.toName}
        </strong>
        <small data-state={last.status}>{mailStatus[last.status]}</small>
      </span>
      <span className="mail-subject">{first.question}</span>
      {last !== first && <span className="mail-cut mail-latest">追问：{last.question}</span>}
      <span className="mail-line">
        <small>{first.taskId === null ? '独立对话' : `任务咨询 #${first.taskId}`}</small>
        <time dateTime={last.createdAt}>{time(last.createdAt)}</time>
      </span>
    </button>
  ))
}

function Activation({ model, prior, lab }: { model: Model; prior: boolean; lab: boolean }) {
  return (
    <small className="mail-cost">
      唤醒会把本次问题{prior && '和这条分支的历史问答'}发给 {model.provider} / {model.model}，
      <strong>{lab ? '模拟演练，不产生实际费用。' : '可能产生费用。'}</strong>
    </small>
  )
}

type Draft = { text: string; requestId?: string; sending?: boolean; error?: string }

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
      <label>
        <span className="mail-cut">{prior ? `追问 ${agent.name} · ${prior.question}` : `与 ${agent.name} 开始新话题`}</span>
        <textarea
          aria-label="对话内容"
          rows={3}
          required
          value={draft.text}
          disabled={draft.sending}
          placeholder={prior ? '沿这封回信继续问…' : '想聊点什么？'}
          onChange={(e) => write({ text: e.target.value })}
        />
      </label>
      <small>仅投递不调用模型，不会自动回复。</small>
      <Activation model={agent} prior={!!prior} lab={lab} />
      {draft.error && <div role="alert">{draft.error}</div>}
      <div className="mail-send">
        <button className="primary" type="submit" disabled={disabled}>
          仅投递
        </button>
        <button type="button" onClick={() => send(true)} disabled={disabled}>
          投递并唤醒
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
  action,
  act,
  reply,
}: Pick<Props, 'desk' | 'refresh' | 'select'> & {
  current: Mail
  index: ReturnType<typeof indexMail>
  action?: Action
  act: (m: Mail, command: Action['command']) => void
  reply: (m: Mail) => void
}) {
  const [sharing, share] = useState<Mail>()
  const anchor = useRef<HTMLElement>(null)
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
    section.closest('.mail-scroll')!.scrollTop = section.offsetTop
  }, [current.id, current.replyTo])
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
          <div className="mail-line">
            <strong>
              {m.fromName}
              {m.replyTo !== null && ' · 追问'}
            </strong>
            <time dateTime={m.createdAt}>{time(m.createdAt)}</time>
          </div>
          <p className="mail-question">{m.question}</p>
          <div className="mail-line">
            <strong>{m.toName}</strong>
            <small role="status" data-state={m.status}>
              {mailStatus[m.status]}
            </small>
          </div>
          {m.status === 'queued' && m.taskId === null ? (
            <div className="mail-wake">
              <small>{action ? (action.error ? '已投递' : '正在请求唤醒…') : '已投递，尚未唤醒。'}</small>
              <Activation model={m} prior={m.replyTo !== null} lab={desk.lab} />
              <button disabled={!!action && !action.error} onClick={() => act(m, 'wake')}>
                唤醒并请求回复
              </button>
            </div>
          ) : (
            <small>
              {m.provider} / {m.model}
              {desk.lab && ' · 模拟演练'}
            </small>
          )}
          {m.status === 'running' && (
            <div className="mail-tools">
              <button disabled={!!action && !action.error} onClick={() => act(m, 'stop')}>
                <Square />
                停止回复
              </button>
            </div>
          )}
          {m.error && <div role="alert">{m.error}</div>}
          {m === current && action?.error && <div role="alert">{action.error}</div>}
          {m.answer && (
            <>
              <div className="mail-answer">
                <Formatted text={m.answer} />
              </div>
              <div className="mail-tools">
                {m.taskId === null && (
                  <button onClick={() => reply(m)}>
                    <Reply />
                    追问
                  </button>
                )}
                <button onClick={() => share(m)}>
                  <Quote />
                  带到工作
                </button>
              </div>
            </>
          )}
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
  const detail = useRef<HTMLDivElement>(null)
  const focusReply = useRef(false)
  function focusEditor() {
    detail.current?.querySelector<HTMLTextAreaElement>('.mail-composer textarea')?.focus()
  }
  useLayoutEffect(() => {
    view.current++
    if (focusReply.current) focusEditor()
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
      if (m.taskId !== null) void refresh()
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
  const topic = current && !taskMail && index.roots.get(current.replyTo ?? current.id)
  const action = current && actions[current.id]
  const relevant = action?.command === 'wake' ? current?.status === 'queued' : current?.status === 'running'
  const topics =
    chat.kind === 'person' ? index.topics.filter(([m]) => m.taskId === null && m.agentId === chat.id) : index.topics
  return (
    <div className="mail-panel">
      {offline && <div role="alert">对话未同步，正在重连。</div>}
      {chat.kind === 'people' ? (
        <div className="mail-scroll">
          <h3 className="mail-caption">找同事聊聊</h3>
          {desk.agents.map((a) => (
            <button
              className="mail-person"
              key={a.id}
              aria-label={'找' + a.name + '聊聊'}
              onClick={() => select({ kind: 'person', id: a.id })}
            >
              <span className="mail-avatar" aria-hidden="true">
                {Array.from(a.name)[0]}
              </span>
              <span className="mail-identity">
                <strong className="mail-cut">{a.name}</strong>
                <small className="mail-cut">{a.role}</small>
              </span>
              {drafts[`person:${a.id}`]?.text ? <small>草稿</small> : <MessageCirclePlus />}
            </button>
          ))}
          {!desk.agents.length && <p className="mail-empty">还没有同事。在团队中添加成员后，就能直接聊聊。</p>}
          <h3 className="mail-caption">最近话题</h3>
          <Topics topics={topics} select={select} />
          {!!desk.agents.length && !topics.length && (
            <p className="mail-empty">{letters ? '还没有对话。点一位同事就能开始，不用先建工作。' : '正在读取对话…'}</p>
          )}
        </div>
      ) : (
        <>
          <div className="mail-heading">
            {back}
            <h3 className="mail-cut">
              {taskMail ? `${current.fromName} → ${current.toName}` : (agent?.name ?? current?.toName)}
              {topic && <small className="mail-cut">{topic.question}</small>}
            </h3>
            {current && !taskMail && (
              <button onClick={() => select({ kind: 'person', id: current.agentId })}>
                <Plus />
                另起话题
              </button>
            )}
          </div>
          {!taskMail && agent && <p className="mail-scope">独立对话 · 不读取项目或其他话题，不自动公开。</p>}
          <div className="mail-scroll mail-detail" key={key} ref={detail}>
            {current && (
              <Thread
                desk={desk}
                refresh={refresh}
                current={current}
                index={index}
                select={select}
                action={relevant ? action : undefined}
                act={act}
                reply={reply}
              />
            )}
            {agent && (chat.kind === 'person' || (current?.answer && !taskMail)) && (
              <Composer
                agent={agent}
                prior={current}
                lab={desk.lab}
                draft={draft}
                write={write}
                send={(wake) => void send(agent.id, wake)}
              />
            )}
            {chat.kind === 'person' && agent && topics.length > 0 && (
              <>
                <h3 className="mail-caption">接着聊</h3>
                <Topics topics={topics} select={select} />
              </>
            )}
            {chat.kind === 'person' && !agent && <p className="mail-empty">找不到这位同事。</p>}
            {chat.kind === 'thread' && !current && (
              <p className="mail-empty">{letters ? '找不到这封信。' : '正在读取对话…'}</p>
            )}
          </div>
        </>
      )}
    </div>
  )
}
