import {
  ArrowUpRight,
  CalendarDays,
  FileCheck2,
  Flag,
  Folder,
  Hourglass,
  MessageCircle,
  Plus,
  UserRoundPlus,
} from 'lucide-react'
import Markdown from 'react-markdown'
import type { Mail } from '../src/mail.ts'
import type { BoardEntry, Desk, RunSummary, Task } from '../src/model.ts'
import { Avatar } from './avatar.tsx'
import { Question } from './board.tsx'
import type { Chat } from './mail.tsx'
import { attempt, questionFor, statuses, taskLink, time, waiting } from './work.ts'
import './today.css'

type Props = {
  desk: Desk
  refresh: () => Promise<void>
  letters: Mail[]
  openChat: (chat: Chat) => void
  create: () => void
}

type Execution = { task: Task; run: RunSummary }

function brief(tasks: Task[]) {
  const questions: { task: Task; entry: BoardEntry; live: boolean }[] = []
  const review: Execution[] = []
  const running: Execution[] = []
  const followUp: Execution[] = []
  const unassigned: Task[] = []
  let count = 0

  for (const task of tasks) {
    if (task.archivedAt || task.acceptedAt) continue
    const [run] = task.runs
    const active = task.runs.filter((r) => r.status === 'running')
    for (const current of active) running.push({ task, run: current })
    // 早先的待决问题与最新交付可以并存，但角标只算一件工作。
    const pending = waiting(task)
    for (const entry of pending) questions.push({ task, entry, live: active.length > 0 })
    let needsAction = pending.length > 0
    if (!run || (run.status === 'succeeded' && !run.agentId)) unassigned.push(task)
    else if (run.status === 'succeeded' && !questionFor(task, run)) {
      review.push({ task, run })
      needsAction = true
    } else if (run.status !== 'succeeded' && run.status !== 'running') {
      followUp.push({ task, run })
      needsAction = true
    }
    if (needsAction) count++
  }
  return { questions, review, running, followUp, unassigned, count }
}

export function attentionCount(tasks: Task[]): number {
  return brief(tasks).count
}

function MorningSky() {
  return (
    <svg
      className="today-sky"
      viewBox="0 0 300 112"
      aria-hidden="true"
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M18 75Q51 44 104 49T208 38" stroke="#e7e4ff" strokeWidth="24" />
      <path d="M143 30q-4-9 8-10c1-16 26-20 31-4q16-5 17 11-23 4-56 3Z" fill="white" stroke="#aaa2e7" strokeWidth="2" />
      <g transform="rotate(-9 85 55)">
        <path
          d="M85 11l1-8M106 16l5-8M122 34l9-5M129 55l11 1M123 76l7 5M107 93l5 9M85 99l-1 9M47 32l-8-6M62 17l-5-9M41 53l-11 1"
          stroke="#ffac39"
          strokeWidth="5"
        />
        <path d="M49 54C50 8 120 5 121 54c1 49-75 49-72 0Z" fill="#ffda60" stroke="#f9a438" strokeWidth="2.5" />
        <path d="M59 39q5-9 17-12" stroke="#fff5bd" strokeWidth="4" />
        <g fill="#ff9275">
          <ellipse cx="66" cy="60" rx="6" ry="3.5" />
          <ellipse cx="105" cy="60" rx="6" ry="3.5" />
        </g>
        <path d="M73 49v5m24-5v5" stroke="var(--ink)" strokeWidth="4.5" />
        <path d="M78 60q7 12 15 0" stroke="var(--ink)" strokeWidth="3.5" />
      </g>
      <path
        d="M10 96Q0 79 22 77c-3-21 30-26 35-4q12-5 17 8 16-3 17 12-34 5-81 3Z"
        fill="white"
        stroke="#9288dc"
        strokeWidth="2.5"
      />
      <path d="m30 103 32-1m8-1h6" stroke="#bfb9f1" strokeWidth="3" />
      <path
        d="M141 81c26 21 64-6 48-21s-32 13-8 21q28 10 59-23"
        stroke="#7665d5"
        strokeWidth="2.5"
        strokeDasharray="4 7"
      />
      <g stroke="#423693" strokeWidth="2.5">
        <path d="m226 36 68-23-24 57-16-17-12 7 2-16Z" fill="#fff" />
        <path d="m242 60 2-16 50-31-40 40Z" fill="#aba0ff" />
        <path d="m254 53 40-40-24 57Z" fill="#dcd7ff" />
      </g>
      <path d="m215 9 2 7 7 2-7 2-2 7-2-7-7-2 7-2Z" fill="#ff8b8b" />
      <path d="m243 78 3 9 9 3-9 3-3 9-3-9-9-3 9-3Z" fill="#ffbc44" />
      <circle cx="17" cy="40" r="4" fill="#64cbb3" />
      <circle cx="159" cy="48" r="3" fill="#ff8b8b" />
    </svg>
  )
}

function ProjectName({ desk, task }: { desk: Desk; task: Task }) {
  const project = desk.projects.find((p) => p.id === task.projectId)
  return (
    <small className="today-project" title={project?.path}>
      <Folder />
      {project?.name ?? '未关联项目'}
    </small>
  )
}

function Progress({ desk, task, run }: Execution & { desk: Desk }) {
  const waitingFor = task.consultations.filter((m) => m.runId === run.id && m.status === 'running')
  return (
    <a className="today-entry" href={taskLink(task, run.id)}>
      <strong>{task.goal}</strong>
      <ProjectName desk={desk} task={task} />
      {waitingFor.length ? (
        waitingFor.map((m) => (
          <span key={m.id}>
            {m.fromName} 正在等 {m.toName} 回信
          </span>
        ))
      ) : (
        <span>
          {run.executor} 正在调查{run.lastActivity && ` · ${run.lastActivity}`}
        </span>
      )}
      <ArrowUpRight />
    </a>
  )
}

function Conversations({ letters, openChat }: Pick<Props, 'letters' | 'openChat'>) {
  const direct = letters.filter((m) => m.taskId === null)
  const queued = direct.filter((m) => m.status === 'queued')
  const replies = direct.filter((m) => m.answer)
  if (!queued.length && !replies.length) return null
  function message(m: Mail) {
    return (
      <button className="today-entry" key={m.id} onClick={() => openChat({ kind: 'thread', id: m.id })}>
        <strong>{m.answer ? `${m.toName} 的回信` : `发给 ${m.toName} · 已投递，待唤醒`}</strong>
        <span className="today-preview">{m.question}</span>
        {m.answer && <span className="today-preview today-reply">{m.answer}</span>}
        <ArrowUpRight />
      </button>
    )
  }
  return (
    <section className="today-section">
      <h2>
        <MessageCircle />
        独立对话
      </h2>
      {queued.map(message)}
      {replies.slice(0, 3).map(message)}
      {replies.length > 3 && (
        <details>
          <summary>另有 {replies.length - 3} 封回信</summary>
          {replies.slice(3).map(message)}
        </details>
      )}
    </section>
  )
}

export function Today({ desk, refresh, letters, openChat, create }: Props) {
  const { questions, review, running, followUp, unassigned, count } = brief(desk.tasks)
  questions.sort((a, b) => Number(!!a.entry.answer) - Number(!!b.entry.answer) || b.entry.id - a.entry.id)
  review.sort((a, b) => (b.run.endedAt ?? '').localeCompare(a.run.endedAt ?? ''))
  const empty = !count && !running.length && !unassigned.length
  const now = new Date()
  const date = now.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' })
  return (
    <article className="today">
      <header className="today-heading">
        <h1>我的一天</h1>
        <time dateTime={now.toISOString()}>
          <CalendarDays />
          {date}
        </time>
        <MorningSky />
        {!empty && (
          <p>
            {count ? `有 ${count} 件工作需要你处理。` : '目前没有待答复或待复核的工作。'}
            {unassigned.length > 0 && `还有 ${unassigned.length} 件待委派。`}
          </p>
        )}
      </header>

      {questions.map(({ task, entry, live }) => (
        <section className="today-decision" key={entry.id}>
          <div className="today-about">
            <strong className={entry.answer ? 'answered' : undefined}>{entry.answer ? '可继续' : '待答复'}</strong>
            <a href={taskLink(task, entry.runId ?? undefined)}>
              {task.goal} <ArrowUpRight />
            </a>
            <ProjectName desk={desk} task={task} />
          </div>
          {task.consultations
            .filter((m) => m.runId === entry.runId)
            .map((m) => (
              <button className="today-source quiet" key={m.id} onClick={() => openChat({ kind: 'thread', id: m.id })}>
                <MessageCircle />
                {m.fromName} 咨询了 {m.toName} · 查看原信
              </button>
            ))}
          <Question desk={desk} refresh={refresh} task={task} entry={entry} live={live} />
        </section>
      ))}

      {review.length > 0 && (
        <section className="today-section">
          <h2>
            <FileCheck2 />
            待复核
          </h2>
          {review.map(({ task, run }) => (
            <a key={run.id} className="today-review" href={taskLink(task, run.id)}>
              <strong>{task.goal}</strong>
              <ProjectName desk={desk} task={task} />
              <span className="today-byline">
                {run.agentId !== null && <Avatar id={run.agentId} size={32} />}
                <span>
                  {run.executor} 提交了{attempt(task, run.id)}成果
                </span>
                {run.endedAt && <time dateTime={run.endedAt}>{time(run.endedAt)}</time>}
              </span>
              <span className="today-preview">
                <Markdown allowedElements={['strong', 'em', 'code']} unwrapDisallowed skipHtml>
                  {run.output.trim().split(/\n\s*\n/, 1)[0] ||
                    task.board.findLast((e) => e.runId === run.id && e.kind === 'note')?.text ||
                    '本次没有返回文字说明。'}
                </Markdown>
              </span>
              <span className="today-open">
                查看这次成果 <ArrowUpRight />
              </span>
            </a>
          ))}
        </section>
      )}

      {running.length > 0 && (
        <section className="today-section">
          <h2>
            <Hourglass />
            进行中
          </h2>
          {running.map(({ task, run }) => (
            <Progress key={run.id} desk={desk} task={task} run={run} />
          ))}
        </section>
      )}

      {followUp.length > 0 && (
        <section className="today-section">
          <h2>
            <Flag />
            需跟进
          </h2>
          {followUp.map(({ task, run }) => (
            <a key={run.id} className="today-entry" href={taskLink(task, run.id)}>
              <strong>{task.goal}</strong>
              <ProjectName desk={desk} task={task} />
              <span className="today-preview">
                {run.executor} · {statuses[run.status]}
                {run.error ? `：${run.error}` : run.status === 'interrupted' && '：服务退出时调查中断，未自动重试。'}
              </span>
              <ArrowUpRight />
            </a>
          ))}
        </section>
      )}

      {empty && (
        <section className="today-start">
          <h2>先找同事聊聊，或交代一件工作</h2>
          <p>单独聊不需要项目。想让团队一起跟进时，再把选中的内容带到工作里。</p>
          <div className="line">
            <button className="primary" onClick={() => openChat({ kind: 'people' })}>
              <MessageCircle />
              找同事聊聊
            </button>
            <button onClick={create}>
              <Plus />
              新建工作
            </button>
          </div>
        </section>
      )}
      <Conversations letters={letters} openChat={openChat} />

      {unassigned.length > 0 && (
        <section className="today-section">
          <h2>
            <UserRoundPlus />
            待委派
          </h2>
          {unassigned.map((task) => {
            const post = task.board.at(-1)
            return (
              <a key={task.id} className="today-entry" href={taskLink(task)}>
                <strong>{task.goal}</strong>
                <ProjectName desk={desk} task={task} />
                <span className="today-preview">
                  {post ? `${post.author}：${post.text}` : task.context || '打开工作，讨论或安排调查'}
                </span>
                <ArrowUpRight />
              </a>
            )
          })}
        </section>
      )}
    </article>
  )
}
