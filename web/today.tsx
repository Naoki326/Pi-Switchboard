import {
  ArrowUpRight,
  CalendarDays,
  FileCheck2,
  Flag,
  Folder,
  Hourglass,
  MessageCircle,
  NotebookPen,
  Plus,
  UserRoundPlus,
} from 'lucide-react'
import { Landscape } from './landscape.tsx'
import Markdown from 'react-markdown'
import { subject } from './MailAttachments.tsx'
import type { Mail } from '../src/mail.ts'
import type { BoardEntry, Desk, RunSummary, Task } from '../src/model.ts'
import { Avatar } from './avatar.tsx'
import { canCancelTask } from '../src/task-state.ts'
import { CancelTask } from './CancelTask.tsx'
import { Question } from './board.tsx'
import type { Chat } from './mail.tsx'
import { activeRuns, attempt, deliveries, familyProgress, reopened, statuses, taskLink, time, waiting, waitingForTeam } from './work.ts'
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
  const running: { task: Task; run?: RunSummary }[] = []
  const followUp: Execution[] = []
  const workflows: Task[] = []
  const unassigned: Task[] = []
  const ready: Task[] = []
  const independent: Task[] = []
  const byId = new Map(tasks.map(task => [task.id, task]))
  const families = new Map<Task, Task[]>()
  const parents = new Map<Task, Task>()
  for (const child of tasks) {
    if (!child.parentTaskId || child.archivedAt) continue
    const parent = byId.get(child.parentTaskId)
    if (!parent || parent.projectId !== child.projectId) continue
    parents.set(child, parent)
    if (!families.has(parent)) families.set(parent, [])
    families.get(parent)!.push(child)
  }
  for (const [parent, children] of families) {
    if ([parent, ...children].every(task => task.archivedAt || task.acceptedAt || task.canceledAt)) families.delete(parent)
  }

  for (const task of tasks) {
    if (task.archivedAt || task.acceptedAt || task.canceledAt) continue
    const grouped = families.has(task) || parents.has(task)
    if (reopened(task)) {
      if (!grouped) running.push({ task })
      continue
    }
    const [run] = task.runs
    const active = activeRuns(task)
    if (!grouped) for (const current of active) running.push({ task, run: current })
    // 只从原黑板收集请求。父任务的进展引用不是另一份待办。
    const pending = waiting(task)
    for (const entry of pending) questions.push({ task, entry, live: active.length > 0 })
    if (task.workflowStatus === 'approval' || task.workflowStatus === 'failed') {
      workflows.push(task)
    } else if (parents.has(task)) {
      const selected = task.separateAcceptance && deliveries(task).find(r => r.cycle === task.cycle && !r.rejectedAt)
      if (selected) review.push({ task, run: selected })
      continue
    } else if (!run || (run.status === 'succeeded' && !run.agentId)) {
      if (grouped) continue
      if (task.ownerAgentId) ready.push(task)
      else if (task.projectId === null) independent.push(task)
      else unassigned.push(task)
    } else if (deliveries(task).includes(run) && !run.rejectedAt) {
      review.push({ task, run })
    } else if (canCancelTask(task)) {
      followUp.push({ task, run })
    } else if (!grouped && run.status === 'succeeded' && !active.length && !pending.length) {
      ready.push(task)
    }
  }
  const requests = [
    ...questions.filter(q => !q.entry.answer).map(q => q.task), ...workflows,
    ...review.map(r => r.task), ...followUp.map(r => r.task),
  ]
  const workCount = new Set(requests.map(task => parents.get(task) ?? task)).size
  return { questions, workflows, review, running, followUp, unassigned, independent, ready, count: requests.length,
    workCount, families, parents }
}

export function attentionCount(tasks: Task[]): number {
  return brief(tasks).count
}

function jumpTo(section: string) {
  const target = document.getElementById(section)!
  target.focus({ preventScroll: true })
  target.scrollIntoView({ block: 'start' })
}

function ProjectName({ desk, task }: { desk: Desk; task: Task }) {
  const project = desk.projects.find((p) => p.id === task.projectId)
  return (
    <small className="today-project" title={project?.path}>
      {project ? <Folder /> : <NotebookPen />}
      {project?.name ?? '独立工作'}{task.ownerAgentId && ` · ${task.owner} 负责`}
    </small>
  )
}

function Progress({ desk, task, run }: Execution & { desk: Desk }) {
  const waitingFor = task.consultations.filter((m) => m.runId === run.id && m.status === 'running')
  return (
    <a className="today-entry" href={taskLink(task, run.autonomous ? undefined : run.id)}>
      <strong>{task.goal}</strong>
      <ProjectName desk={desk} task={task} />
      {run.nextStep ? <span>{waitingForTeam(task, run)}。随后{run.nextStep}</span> : waitingFor.length ? (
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
        <strong>{m.answer ? `${m.toName} 的回信` : `发给 ${m.toName} · 待处理`}</strong>
        <span className="today-preview">{subject(m)}</span>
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
  const { questions, workflows, review, running, followUp, unassigned, independent, ready, count, workCount, families, parents } = brief(desk.tasks)
  questions.sort((a, b) => Number(!!a.entry.answer) - Number(!!b.entry.answer) || b.entry.id - a.entry.id)
  review.sort((a, b) => (b.run.endedAt ?? '').localeCompare(a.run.endedAt ?? ''))
  const empty = !count && !questions.length && !families.size && !running.length && !unassigned.length && !independent.length && !ready.length
  const pending = questions.filter(({ entry }) => !entry.answer).length
  const shortcuts = [
    ['workflows', '工作流', workflows.length],
    ['decisions', '待答复', pending],
    ['resume', '可继续', questions.length - pending],
    ['reviews', '待复核', review.length],
    ['follow', '需跟进', followUp.length],
    ['families', '整体进展', families.size],
    ['running', '进行中', running.length],
    ['ready', '待推进', ready.length],
    ['assign', '待委派', unassigned.length],
    ['independent', '独立工作', independent.length],
  ] as const
  const visible = shortcuts.filter(([, , size]) => size)
  const now = new Date()
  const date = now.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' })
  return (
    <article className="today">
      <header className="today-heading">
        <Landscape />
        <time dateTime={now.toISOString()}>
          <CalendarDays />
          {date}
        </time>
        <h1>我的一天</h1>
        <p>
          {count ? (
            <>
              <b>{workCount}</b> 件工作有 <b>{count}</b> 项等你处理
            </>
          ) : questions.length ? (
            '已记录答复，可按需继续'
          ) : running.length || families.size ? (
            '工作进行中，暂无待复核或待答复事项'
          ) : ready.length ? (
            `有 ${ready.length} 件工作待推进`
          ) : unassigned.length ? (
            <>
              <b>{unassigned.length}</b> 件工作待委派
            </>
          ) : independent.length ? (
            `有 ${independent.length} 件独立工作`
          ) : (
            '目前没有待处理的工作'
          )}
        </p>
      </header>
      {visible.length > 1 && (
        <div className="today-jump" role="group" aria-label="跳到事项">
          {visible.map(([section, label, size]) => (
            <button key={section} onClick={() => jumpTo(section)}>
              {label}
              <b>{size}</b>
            </button>
          ))}
        </div>
      )}

      {workflows.map((task, i) => <section className="today-decision" key={task.id} id={i === 0 ? 'workflows' : undefined} tabIndex={-1}>
        <div className="today-about"><strong>{task.workflowStatus === 'approval' ? '工作流待确认' : '工作流失败'}</strong>
          <a href={'#capabilities/workflows/' + task.id}>{task.goal} <ArrowUpRight/></a>
          <ProjectName task={task} desk={desk}/>
        </div>
        {task.workflowStatus === 'failed' && <CancelTask task={task} refresh={refresh} />}
      </section>)}
      {questions.map(({ task, entry, live }, index) => (
        <section
          className="today-decision"
          key={entry.id}
          tabIndex={-1}
          id={index === pending ? 'resume' : index === 0 ? 'decisions' : undefined}
        >
          <div className="today-about">
            <strong className={entry.answer ? 'answered' : undefined}>{entry.answer ? '可继续' : '待答复'}</strong>
            <a href={taskLink(task, entry.runId ?? undefined)}>
              {parents.has(task) && `${parents.get(task)!.goal} › `}{task.goal} <ArrowUpRight />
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
        <section className="today-section" id="reviews" tabIndex={-1}>
          <h2>
            <FileCheck2 />
            待复核
          </h2>
          {review.map(({ task, run }) => (
            <a key={run.id} className="today-review" href={taskLink(task, run.id)}>
              <strong>{parents.has(task) && `${parents.get(task)!.goal} › 单独验收：`}{task.goal}</strong>
              <ProjectName desk={desk} task={task} />
              <span className="today-byline">
                {run.agentId !== null && <Avatar id={run.agentId} size={32} />}
                <span>
                  {run.executor} 提交了{attempt(task, run.id)}成果{run.overall?.gaps.length || run.documentGaps ? ' · 阶段成果，仍有缺口' : ''}
                </span>
                {run.endedAt && (
                  <time dateTime={run.endedAt} title={time(run.endedAt)}>
                    {new Date(run.endedAt).toLocaleString('zh-CN', {
                      month: 'short',
                      day: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                      hour12: false,
                    })}
                  </time>
                )}
              </span>
              <span className="today-preview">
                <Markdown allowedElements={['strong', 'em', 'code']} unwrapDisallowed skipHtml>
                  {/^(?:[\[{]|```(?:json|artifact|mindmap))/i.test(run.output.trim()) ? '打开工作查看完整成果' : run.output.trim().split(/\n\s*\n/, 1)[0] ||
                    task.board.findLast((e) => e.runId === run.id && e.kind === 'note' && e.agentId)?.text ||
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

      {followUp.length > 0 && (
        <section className="today-section" id="follow" tabIndex={-1}>
          <h2>
            <Flag />
            需跟进
          </h2>
          {followUp.map(({ task, run }) => (
            <div key={run.id} className="today-follow">
              <a className="today-entry" href={taskLink(task, run.id)}>
                <strong>{task.goal}</strong>
                <ProjectName desk={desk} task={task} />
                <span className="today-preview">
                  {run.executor} · {run.rejectedAt ? '已退回' : statuses[run.status]}
                  {run.error ? `：${run.error}` : run.status === 'interrupted' && '：服务退出时调查中断，未自动重试。'}
                </span>
                <ArrowUpRight />
              </a>
              <CancelTask task={task} refresh={refresh} />
            </div>
          ))}
        </section>
      )}

      {families.size > 0 && <section className="today-section" id="families" tabIndex={-1}>
        <h2><Hourglass />整体进展</h2>
        {[...families].map(([parent, children]) => <a key={parent.id} className="today-entry" href={taskLink(parent)}>
          <strong>{parent.goal}</strong><ProjectName desk={desk} task={parent} />
          <span>{parent.archivedAt ? '父任务已归档' : familyProgress(parent)}</span>
          {children.map(child => <span key={child.id}>#{child.id} {child.goal} · {child.owner} 负责 · {familyProgress(child, parent)}</span>)}
          <ArrowUpRight />
        </a>)}
      </section>}

      {running.length > 0 && (
        <section className="today-section" id="running" tabIndex={-1}>
          <h2>
            <Hourglass />
            进行中
          </h2>
          {running.map(({ task, run }) => run ? <Progress key={run.id} desk={desk} task={task} run={run} /> : (
            <a className="today-entry" key={task.id} href={taskLink(task)}>
              <strong>{task.goal}</strong><ProjectName desk={desk} task={task} />
              <span>已重新打开，尚未启动执行</span><ArrowUpRight />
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

      {(
        [
          ['ready', '待推进', Hourglass, ready],
          ['assign', '待委派', UserRoundPlus, unassigned],
          ['independent', '独立工作', NotebookPen, independent],
        ] as const
      ).map(([id, title, Icon, tasks]) =>
        tasks.length ? (
          <section key={id} className="today-section" id={id} tabIndex={-1}>
            <h2>
              <Icon />
              {title}
            </h2>
            {tasks.map((task) => {
              const post = task.board.at(-1)
              return (
                <a key={task.id} className="today-entry" href={taskLink(task)}>
                  <strong>{task.goal}</strong>
                  {task.projectId !== null && <ProjectName desk={desk} task={task} />}
                  <span className="today-preview">
                    {id === 'ready' ? `${task.owner} 负责 · 打开工作安排下一步` : post
                      ? `${post.author}：${post.text}`
                      : task.context || (task.projectId === null ? '打开黑板，记录进展和决定' : '打开工作，讨论或安排调查')}
                  </span>
                  <ArrowUpRight />
                </a>
              )
            })}
          </section>
        ) : null,
      )}
    </article>
  )
}
