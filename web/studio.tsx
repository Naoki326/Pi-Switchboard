import { useState } from 'react'
import { api } from './forms.tsx'
import { ArrowUpRight, ChevronDown, MessagesSquare, Plus } from 'lucide-react'
import type { Desk, RunSummary, Task } from '../src/model.ts'
import { states, time, useReport } from './history.tsx'
import { mailStatus } from './board.tsx'
import { Portrait, Room, type Member } from './room.tsx'
import { SourceClip } from './source-clip.tsx'
import './studio.css'

type Props = { desk: Desk; refresh: () => Promise<void>; selected: number; newAgent: () => void; newProject: () => void; newTask: () => void }

function destination(task: Task, run?: RunSummary) {
  return `#desk/${task.id}` + (run ? `/${run.id}` : '')
}

function focusFor(task: Task) {
  const questions = task.board.filter(entry => entry.kind === 'question')
  const pending = questions.find(entry => entry.answer === null)
  const running = task.runs.find(run => run.status === 'running')
  const paused = questions.find(entry => entry.answer !== null && !entry.continuationId)
  const run = task.runs.find(r => r.id === task.acceptedRunId) ?? running ?? task.runs[0]
  const delivery = run?.status === 'succeeded' && run.agentId !== null && !questions.some(q => q.runId === run.id)
  const latest = task.board.at(-1)
  const date = run?.endedAt ?? run?.startedAt ?? task.createdAt
  const note = latest && latest.kind !== 'question' && latest.createdAt >= date ? latest : undefined
  const entry = pending ?? (!running && !task.acceptedAt ? paused ?? note : undefined)
  const updated = entry?.answeredAt ?? entry?.createdAt ?? task.acceptedAt ?? date
  function next(rank: number, status: string, action: string) {
    return { task, run, entry, updated, delivery, rank, status, action }
  }
  if (pending) return next(0, '等你答复', '答复问题')
  if (task.acceptedAt) return next(6, '已验收', '查看验收记录')
  if (running) return next(2, '执行中', '查看现场')
  if (paused) return next(1, '已答复 · 可继续', '查看答复并继续')
  if (!run) return next(entry ? 3 : 5, '未执行', task.projectId ? '去委派' : '关联项目')
  if (delivery) return next(3, '待复核', '复核这次交付')
  return next(4, states[run.status], run.status === 'failed' ? '查看失败原因' : '查看执行记录')
}

type Work = ReturnType<typeof focusFor>

function excerpt(text: string) {
  return text.split('\n').map(line => line.trim().replace(/^#+\s*/, '').replace(/\*\*|`/g, ''))
    .find(line => line && !/^(结论|调查报告|调查成果|摘要)[：:]?$/.test(line))
}

function relation(task: Task, run?: RunSummary) {
  if (run?.replyTo != null) {
    const question = task.board.find(entry => entry.id === run.replyTo)
    if (question) return `根据你对「${question.text}」的答复继续`
  }
  if (run?.sourceRunId) {
    const source = task.runs.find(r => r.id === run.sourceRunId)
    if (source) return `基于 ${source.executor} 的成果补充调查`
  }
}

const boardActions = { note: '黑板留言', decision: '记录决定', question: '提出问题' }

function runAction(task: Task, run: RunSummary) {
  if (!run.model) return '旧版模拟样本'
  if (run.id === task.acceptedRunId) return '成果已验收'
  if (run.status !== 'succeeded') return states[run.status]
  return task.board.some(e => e.kind === 'question' && e.runId === run.id) ? '提出问题' : '交付成果'
}

function activity(task: Task) {
  const byId = new Map(task.runs.map(run => [run.id, run]))
  const asked = new Set(task.board.filter(e => e.kind === 'question').map(e => e.runId))
  const posts = task.board.map(entry => ({
    key: `board-${entry.id}`, date: entry.createdAt, author: entry.author, agentId: entry.agentId,
    action: boardActions[entry.kind], text: entry.text, answer: entry.answer, href: destination(task, task.runs.find(r => r.id === entry.runId)),
    context: entry.runId ? relation(task, byId.get(entry.runId)) : undefined,
  }))
  const runs = task.runs.filter(run => !asked.has(run.id))
    .map(run => ({
      key: run.id, date: run.endedAt ?? run.startedAt, author: run.executor, agentId: run.agentId,
      action: runAction(task, run),
      text: run.error || (run.status === 'running' ? run.lastActivity : excerpt(run.output)),
      answer: null, href: destination(task, run), context: relation(task, run),
    }))
  const consultations = task.consultations.map(m => ({
    key: 'mail-' + m.id, date: m.createdAt, author: m.toName, agentId: m.agentId,
    action: mailStatus[m.status], text: `收到 ${m.fromName} 的定向咨询`,
    answer: null, href: '#mail/' + m.id, context: undefined,
  }))
  return [...posts, ...runs, ...consultations].sort((a, b) => b.date.localeCompare(a.date))
}

function Rehearsal({ desk, refresh }: Pick<Props, 'desk' | 'refresh'>) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function begin() {
    setBusy(true)
    setError('')
    try {
      const agentId = desk.agents.find(a => a.model === 'lead')!.id
      const consultant = desk.agents.find(a => a.model === 'scout')!
      const { id } = await api('/tasks', {
        agentId, projectId: desk.projects[0].id, goal: '订单首屏为什么加载两次？',
        criteria: '找出调用位置，区分静态代码和实际网络请求。', context: '请咨询林深核对启动源码，确认验收范围后再交付。',
      })
      await api(`/tasks/${id}/runs`, { agentId, collaborate: true, consultantIds: [consultant.id], requestId: crypto.randomUUID() })
      await refresh()
      location.hash = 'home/' + id
    } catch (e) { setError(String(e)) }
    finally { setBusy(false) }
  }
  return <div className="rehearse">
    <button className="primary" onClick={() => void begin()} disabled={busy}>
      {busy ? '正在委派…' : desk.tasks.length ? '再演练一次' : '发起模拟协作'}
    </button>
    {error && <div role="alert">{error}</div>}
  </div>
}

export function Studio({ desk, newAgent, newProject, newTask, selected, refresh }: Props) {
  const work = desk.tasks.filter(task => !task.archivedAt).map(focusFor)
    .sort((a, b) => a.rank - b.rank || b.updated.localeCompare(a.updated))
  const current = work.find(item => item.task.id === selected) ?? work[0]
  const waiting = work.filter(item => item !== current && item.entry?.kind === 'question' && item.entry.answer === null)
  return <div className="studio-scroll">
    <div className="studio-grid">
      <div className="studio-nav">
        {current && <label className="studio-switch">
          <span>切换任务</span>
          <select aria-label="切换任务" value={current.task.id} onChange={event => { location.hash = 'home/' + event.target.value }}>
            {work.map(({ task, status }) => <option key={task.id} value={task.id}>{status} · {task.goal}</option>)}
          </select><ChevronDown aria-hidden="true"/>
        </label>}
        {desk.practice === 'available' && <a className="try-it" href="./practice/">协作演练<ArrowUpRight/></a>}
        {desk.practice === 'active' && current && <Rehearsal desk={desk} refresh={refresh}/>}
        <a href="#desk">全部任务<ArrowUpRight aria-hidden="true"/></a>
      </div>
      {current ? <Workspace key={current.task.id} work={current} desk={desk}/> : <>
        <div className="studio-stage"><Room members={[]}/></div>
        <section className="studio-letter studio-welcome">
          {desk.practice === 'active' ? <>
            <h1>订单首屏为什么加载两次？</h1>
            <p>北辰会请林深查启动代码，把发现写到黑板，再请你决定验收范围。你可以离开，稍后回来答复。</p>
            <p>使用独立示例项目和脚本模拟模型，不调用日常模型。记录只保存在演练区。</p>
            <Rehearsal desk={desk} refresh={refresh}/>
          </> : <>
          <h1>{desk.tasks.length ? '当前任务都已归档' : '想先查清什么？'}</h1>
          <p>{desk.projects.length ? '写下工作目标和验收要求。创建任务不会启动执行。' : '添加本地项目，再写下工作目标。添加目录不会调用模型。'}</p>
          <div className="studio-actions">
            {!desk.agents.length && <button onClick={newAgent}>添加成员</button>}
            <button className="studio-primary" onClick={desk.projects.length ? newTask : newProject}>
              <Plus/>{desk.projects.length ? '创建任务' : '添加第一个项目'}
            </button>
          </div>
          </>}
        </section>
      </>}
      {waiting.length > 0 && <section className="studio-waiting">
        <h2>还有问题等你答复</h2>
        {waiting.map(({ task, entry }) => <a key={task.id} href={destination(task)}>
          <span>{task.goal}</span>{entry?.text}<ArrowUpRight/>
        </a>)}
      </section>}
    </div>
  </div>
}

function Workspace({ work, desk }: { work: Work; desk: Desk }) {
  const { task, run, entry } = work
  const items = activity(task)
  const members = new Map<number, Member>()
  for (const { agentId, author, action, href } of items) {
    if (agentId !== null && !members.has(agentId)) members.set(agentId, { id: agentId, name: author, action, href })
  }
  return <>
    <section className="studio-stage" aria-label="本任务的执行者、发言者与咨询成员">
      <Room members={[...members.values()]} focus={entry ? entry.agentId : run?.agentId}/>
    </section>
    <Dispatch work={work} project={desk.projects.find(p => p.id === task.projectId)?.name}/>
    <section className="studio-log" aria-label="黑板与交付">
      <div className="studio-log-head">
        <h2>黑板与交付</h2><a href={destination(task)}><MessagesSquare/>留言或记决定</a>
      </div>
      {!items.length && <p>还没有黑板留言或执行记录。</p>}
      {items.map(item => <a className="studio-event" href={item.href} key={item.key}>
        {item.agentId !== null ? <Portrait id={item.agentId}/> : <span className="studio-initial">{item.author.slice(0, 1)}</span>}
        <div>
          <div className="studio-byline"><b>{item.author}</b>{item.action}<time dateTime={item.date}>{time(item.date)}</time></div>
          {item.context && <p className="studio-context">{item.context}</p>}
          {item.text && <p>{item.text}</p>}
          {item.answer !== null && <p className="studio-answer">你的答复　{item.answer}</p>}
        </div>
      </a>)}
    </section>
  </>
}

function Dispatch({ work, project }: { work: Work; project?: string }) {
  const { task, run, entry, updated, action, status } = work
  const delivery = !entry && work.delivery
  const report = useReport(delivery ? run : undefined)
  const finding = entry?.text || (delivery && excerpt(report.data?.output || run.output))
  const id = entry ? entry.agentId : run?.agentId
  const author = entry?.author ?? run?.executor ?? task.creator
  const signed = entry ? boardActions[entry.kind] : run ? relation(task, run) || runAction(task, run) : '创建任务'
  const question = entry?.kind === 'question'
  const signedAt = entry?.createdAt ?? run?.endedAt ?? run?.startedAt ?? updated
  return <section className="studio-letter" aria-label="工作焦点">
    <div className="studio-meta"><span className="cut">{project || '未关联项目'}</span><span>负责人 {task.owner}</span><b>{status}</b></div>
    <div className="studio-signature">
      {id != null && <Portrait id={id}/>}
      <div><strong>{author} · {signed}</strong><time dateTime={signedAt}>{time(signedAt)}</time></div>
    </div>
    <h1><span>{finding || task.goal}</span></h1>
    {finding && finding !== task.goal && <p className="studio-goal">目标　{task.goal}</p>}
    {question && entry.answer !== null && <p>你的答复　{entry.answer}</p>}
    {!entry && run?.question && <p>补充要求　{run.question}</p>}
    {!entry && run?.error && <p className="studio-error">{run.error}</p>}
    {run?.status === 'running' && run.lastActivity && <p>{run.executor} · {run.lastActivity}</p>}
    {!run && task.criteria && <p>验收要求　{task.criteria}</p>}
    <div className="studio-actions">
      <a href={destination(task)}>查看黑板<ArrowUpRight/></a>
      <a className="studio-primary" href={destination(task, question ? undefined : run)}>{action}<ArrowUpRight/></a>
    </div>
    {report.data && <SourceClip events={report.data.events}/>}
    {report.error && <p>无法加载执行记录。<button onClick={report.reload}>重新加载</button></p>}
  </section>
}
