import {
  ArrowUpRight,
  Flag,
  Hourglass,
  MessageCircle,
  NotebookPen,
  Plus,
  UserRoundPlus,
} from 'lucide-react'
import Markdown from 'react-markdown'
import { subject } from './MailAttachments.tsx'
import type { Mail } from '../src/mail.ts'
import type { BoardEntry, Desk, RunSummary, Task } from '../src/model.ts'
import { needsFollowUp } from '../src/task-state.ts'
import { isStage } from '../src/delivery-facts.ts'
import { pendingSteps, progressOf, recovering, supervisionProgress } from '../src/progress.ts'
import { hasActiveStation, historyProjects, internalProgress } from './internal.ts'
import { CancelTask } from './CancelTask.tsx'
import { Question } from './board.tsx'
import type { Chat } from './mail.tsx'
import { activeRuns, attempt, deliveries, familyProgress, pendingSelections, reopened, statuses, taskLink, time, waiting } from './work.ts'
import './today.css'

type Props = {
  desk: Desk
  refresh: () => Promise<void>
  letters: Mail[]
  openChat: (chat: Chat) => void
  create: () => void
  findWork: (query: string) => void
}

type Execution = { task: Task; run: RunSummary }

export function brief(tasks: Task[]) {
  const questions: { task: Task; entry: BoardEntry; live: boolean }[] = []
  const review: Execution[] = []
  const choices = tasks.filter(t => !t.archivedAt && !t.closedAt && !t.canceledAt).flatMap(task =>
    pendingSelections(task).map(plan => ({ task, plan })))
  const running: Task[] = []
  const advancing = new Set<Task>()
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
    if ([parent, ...children].every(task => task.archivedAt || task.closedAt || task.canceledAt)) families.delete(parent)
  }

  for (const task of tasks) {
    if (task.archivedAt || task.closedAt || task.canceledAt) continue
    const grouped = families.has(task) || parents.has(task)
    const [run] = task.runs
    const active = activeRuns(task)
    const underway = active.length > 0 || pendingSteps(task).length > 0 || task.reviews.some(r => r.status === 'running') ||
      hasActiveStation(task) ||
      (run && run.workRevision === task.workRevision && recovering(run))
    if (underway) advancing.add(parents.get(task) ?? task)
    if (!grouped && (underway || reopened(task))) running.push(task)
    // 只从原黑板收集请求。父任务的进展引用不是另一份待办。
    const pending = waiting(task)
    for (const entry of pending) questions.push({ task, entry, live: active.length > 0 })
    const selected = deliveries(task).find(r => r.workRevision === task.workRevision && !isStage(r) && !r.rejectedAt &&
      (task.separateAcceptance || task.dependencies?.some(p => !p.withdrawn && !p.runId && !p.error &&
        p.inputs.some(i => i.kind === 'acceptance' && i.source === task.id && (!i.runId || i.runId === r.id)))))
    if (selected) review.push({ task, run: selected })
    if (task.workflowStatus === 'approval' || task.workflowStatus === 'failed' || task.workflowStatus === 'paused') {
      workflows.push(task)
    } else if (parents.has(task)) {
      continue
    } else if (underway || reopened(task)) {
      // An internal attempt is not a request for the user to take over.
      continue
    } else if (!run || (run.status === 'succeeded' && !run.agentId)) {
      if (grouped) continue
      if (task.ownerAgentId) ready.push(task)
      else if (task.projectId === null) independent.push(task)
      else unassigned.push(task)
    } else if (deliveries(task).includes(run) && !run.rejectedAt) {
      if (!grouped && !selected) ready.push(task)
    } else if (needsFollowUp(task)) {
      followUp.push({ task, run })
    } else if (!grouped && run.status === 'succeeded' && !active.length && !pending.length) {
      ready.push(task)
    }
  }
  const requests = [
    ...questions.filter(q => !q.entry.answer).map(q => q.task), ...workflows.filter(task => task.workflowStatus === 'approval'),
    ...choices.map(c => c.task), ...review.map(r => r.task), ...followUp.filter(r => r.run.rejectedAt).map(r => r.task),
  ]
  const workCount = new Set(requests.map(task => parents.get(task) ?? task)).size
  for (const task of requests) advancing.delete(parents.get(task) ?? task)
  return { advancing: advancing.size, questions, workflows, choices, review, running, followUp, unassigned, independent, ready, count: requests.length,
    workCount, families, parents, requests }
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
      {project?.name ?? '独立工作'} · #{task.id} · {task.owner} 负责
    </small>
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
    <details className="today-section today-conversations">
      <summary><MessageCircle /> 独立对话</summary>
      {queued.map(message)}
      {replies.slice(0, 3).map(message)}
      {replies.length > 3 && (
        <details>
          <summary>另有 {replies.length - 3} 封回信</summary>
          {replies.slice(3).map(message)}
        </details>
      )}
    </details>
  )
}

function workScopes(desk: Desk) {
  const history = historyProjects(desk.tasks)
  const counts = new Map<number | null, number>()
  let total = 0
  for (const task of desk.tasks) {
    if (task.archivedAt) continue
    total++
    counts.set(task.projectId, (counts.get(task.projectId) ?? 0) + 1)
  }
  return [
    { href: '#desk', name: '跨项目全部', label: '跨项目全部工作', path: null, count: total },
    { href: '#project/none', name: '独立工作', label: '独立工作（不属任何项目）', path: null, count: counts.get(null) ?? 0 },
    ...desk.projects.filter(p => !history.has(p.id)).map(p => ({ href: `#project/${p.id}`, name: p.name, label: p.name, path: p.path, count: counts.get(p.id) ?? 0 })),
  ]
}

function headline(task: Task, parent?: Task) {
  if (task.reviews.length > 3 && progressOf(task).phase === '进行中') return `${task.owner} 正在协调分工`
  return familyProgress(task, parent)
}

export function Today({ desk, refresh, letters, openChat, create, findWork }: Props) {
  const completed = desk.tasks.filter(t => t.completion && !t.canceledAt && !t.archivedAt)
    .sort((a, b) => b.completion!.completedAt.localeCompare(a.completion!.completedAt)).slice(0, 5)
  const { advancing, questions, workflows, choices, review, running, followUp, unassigned, independent, ready, count, workCount, families, parents, requests } = brief(desk.tasks)
  const scopes = workScopes(desk)
  const needsMe = new Set(requests.map(task => parents.get(task) ?? task))
  questions.sort((a, b) => Number(!!a.entry.answer) - Number(!!b.entry.answer) || b.entry.id - a.entry.id)
  review.sort((a, b) => (b.run.endedAt ?? '').localeCompare(a.run.endedAt ?? ''))
  const empty = !completed.length && !count && !followUp.length && !workflows.length && !questions.length && !families.size && !running.length && !unassigned.length && !independent.length && !ready.length
  const pending = questions.filter(({ entry }) => !entry.answer).length
  const shortcuts = [
    ['workflows', '工作流', workflows.length],
    ['decisions', '待答复', pending],
    ['resume', '可继续', questions.length - pending],
    ['choices', '待你选择', choices.length],
    ['reviews', '约定验收', review.length],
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
  const heading = (
    <header className="today-heading" aria-label="今日总览与全局检索">
      <div>
        <time dateTime={now.toISOString()}>{date}</time>
        <h1>我的一天</h1>
        <p>
          {count ? (
            <>
              <b>{workCount}</b> 件工作有 <b>{count}</b> 项等你处理
            </>
          ) : questions.length ? (
            '已记录答复，可按需继续'
          ) : running.length || families.size ? (
            '暂无需要你决定的事项'
          ) : followUp.length || workflows.length ? (
            '有工作需跟进，暂无需要你决定的事项'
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
          {advancing > 0 && <>；另有 <b>{advancing}</b> 件正由负责人自行推进。</>}
        </p>
        {visible.length > 1 && (
          <div className="today-jump" role="group" aria-label="跳到事项">
            {visible.map(([section, label, size]) => (
              <button key={section} onClick={() => jumpTo(section)}>{label}<b>{size}</b></button>
            ))}
          </div>
        )}
      </div>
      <form className="today-finder" onSubmit={event => {
        event.preventDefault()
        findWork(String(new FormData(event.currentTarget).get('q') ?? ''))
      }}>
        <div className="today-search">
          <input type="search" name="q" aria-label="免选项目检索全部工作" placeholder="免选项目搜目标、负责人或 #编号…" />
          <button type="submit">查找全部</button>
        </div>
        <div className="today-scopes">
          <span>直达范围：</span>
          <a href="#artifacts">作品</a>
          {scopes.map(scope => <a key={scope.href} href={scope.href}>{scope.name} ({scope.count})</a>)}
        </div>
      </form>
    </header>
  )

  const sheet = (
    <div className="today-sheet">
      {!count && <p className="today-clear">
        待办已清空，{advancing ? `同事仍在推进 ${advancing} 件工作。` : '暂无自行推进的工作。'}{!completed.length && '可在上方查找全部工作。'}
      </p>}
      {choices.map(({ task, plan }, i) => <section className="today-decision" key={plan.id} id={i === 0 ? 'choices' : undefined}>
        <div className="today-about"><strong>待你选择</strong>
          <h3><a href={taskLink(task)}>为「{plan.step}」选版 <ArrowUpRight /></a></h3>
          <p>{task.goal} · 其他步骤可独立推进</p>
        </div>
      </section>)}
      {workflows.map((task, i) => <section className="today-decision" key={task.id} id={i === 0 ? 'workflows' : undefined} tabIndex={-1}>
        <div className="today-about"><strong>{task.workflowStatus === 'approval' ? '工作流待确认' : task.workflowStatus === 'paused' ? '工作流已暂停' : '工作流失败'}</strong>
          <ProjectName task={task} desk={desk}/>
          <h3><a href={'#capabilities/workflows/' + task.id}>{task.goal} <ArrowUpRight/></a></h3>
        </div>
        <CancelTask task={task} refresh={refresh} />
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
            <ProjectName desk={desk} task={task} />
            <h3><a href={taskLink(task, entry.runId ?? undefined)}>
              {parents.has(task) && `${parents.get(task)!.goal} › `}{task.goal} <ArrowUpRight />
            </a></h3>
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
          <h2>约定验收</h2>
          {review.map(({ task, run }) => (
            <a key={run.id} className="today-review" href={taskLink(task, run.id)}>
              <div className="today-byline">
                <strong className="answered">等待约定的验收</strong>
                <ProjectName desk={desk} task={task} />
                <span>
                  {run.executor} 提交了{attempt(task, run.id)}成果{isStage(run) ? ' · 阶段成果，仍有缺口' : ''}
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
              </div>
              <h3>{parents.has(task) && `${parents.get(task)!.goal} › 单独验收：`}{task.goal} <ArrowUpRight /></h3>
              <div className="today-preview">
                <strong>交付摘要：</strong>
                <Markdown allowedElements={['strong', 'em', 'code']} unwrapDisallowed skipHtml>
                  {/^(?:[\[{]|```(?:json|artifact|mindmap))/i.test(run.output.trim()) ? '打开工作查看完整成果' : run.output.trim().split(/\n\s*\n/, 1)[0] ||
                    task.board.findLast((e) => e.runId === run.id && e.kind === 'note' && e.agentId)?.text ||
                    '本次没有返回文字说明。'}
                </Markdown>
              </div>
              <div className="today-actions">
                <small>进入工作后可查看交付、提出意见或验收</small>
                <span className="today-open">查看这次成果 <ArrowUpRight /></span>
              </div>
            </a>
          ))}
        </section>
      )}
    </div>
  )

  const attention = (
    <section aria-labelledby="need-me">
      <div className="today-col-head">
        <h2 id="need-me">需要我处理 · {count}</h2>
        <small>拍板取舍与保留选择</small>
      </div>
      {sheet}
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
                  {run.supervision ? ` · ${supervisionProgress(run)}` : run.error ? `：${run.error}` : run.status === 'interrupted' && '：服务退出时调查中断，未自动重试。'}
                </span>
                <ArrowUpRight />
              </a>
              <CancelTask task={task} refresh={refresh} />
            </div>
          ))}
        </section>
      )}

      {!!completed.length && <section className="today-section"><h2>近期完成</h2>
        {completed.map(task => <a className="today-entry today-completed" key={task.id} href={taskLink(task, task.completion!.runId)}>
          <strong>已完成 · {task.goal}</strong>
          <span className="today-preview">{task.completion!.conclusion}</span>
          <span className="line">{attempt(task, task.completion!.runId)}交付 · 不自动上线
            <span className="end">查看交付 <ArrowUpRight /></span>
          </span>
        </a>)}
      </section>}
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
    </section>
  )

  const progress = (
    <section aria-labelledby="team-auto">
        <div className="today-col-head">
          <h2 id="team-auto">同事自行推进 · {advancing}</h2>
          <small>{advancing === running.length + families.size ? '当前无需你介入' : '另列其他工作进展'}</small>
        </div>
        <div className="today-ledger">
          {!running.length && !families.size && <p>暂无自行推进的工作</p>}
          {families.size > 0 && <section className="today-section" id="families" tabIndex={-1}>
            <h2>整体进展</h2>
            {[...families].map(([parent, children]) => <a key={parent.id} className="today-entry" href={taskLink(parent)}>
              <ProjectName desk={desk} task={parent} />
              <strong>{parent.goal}</strong>
              <span>{needsMe.has(parent) && <b className="today-wait">需你处理</b>}{parent.archivedAt ? '父任务已归档' : headline(parent)}</span>
              <span>{internalProgress([parent, ...children])}</span>
              {children.map(child => <span key={child.id}>#{child.id} {child.goal} · {child.owner} 负责 · {headline(child, parent)}</span>)}
            </a>)}
          </section>}
          {running.length > 0 && <section className="today-section" id="running" tabIndex={-1}>
            <h2>进行中</h2>
            {running.map(task => {
              const progress = progressOf(task)
              return <a className="today-entry" key={task.id} href={taskLink(task)}>
                <ProjectName desk={desk} task={task} />
                <strong>{task.goal}</strong>
                <span><b className={pendingSteps(task).length || needsMe.has(task) ? 'today-wait' : undefined}>{progress.phase}</b>{headline(task)}</span>
                <span>{internalProgress([task])}</span>
              </a>
            })}
          </section>}
        </div>
        <section className="today-directory">
          <div className="today-col-head">
            <h2>免选项目查工作</h2>
            <small>共 {scopes[0].count} 件活跃</small>
          </div>
          <div className="today-ranges">
            {scopes.map(scope => <a key={scope.href} href={scope.href}>
              <span>{scope.label}{scope.path && <small> {scope.path}</small>}</span>
              <b>{scope.count} 件 →</b>
            </a>)}
          </div>
        </section>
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
              return (
                <a key={task.id} className="today-entry" href={taskLink(task)}>
                  <strong>{task.goal}</strong>
                  <ProjectName desk={desk} task={task} />
                  <span className="today-preview">{progressOf(task).description}</span>
                  <ArrowUpRight />
                </a>
              )
            })}
          </section>
        ) : null,
      )}
    </section>
  )

  return (
    <article className="today">
      {heading}
      <div className="today-columns">
        {attention}
        {progress}
      </div>
    </article>
  )
}
