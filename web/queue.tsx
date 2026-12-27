import { useEffect, useRef, useState, type ReactNode } from 'react'
import { AlertCircle, ArrowDown, ArrowUp, CheckCheck, CircleDashed, CirclePlay, ClipboardCheck, Search, SlidersHorizontal, X } from 'lucide-react'
import type { Desk, Task } from '../src/model.ts'
import { elapsed, states } from './history.tsx'
import './queue.css'

export const code = (id: number) => 'T-' + String(id).padStart(3, '0')
const activeRun = (task: Task) => task.runs.find(r => r.status === 'running')
const groups = ['待我处理', '执行中', '待委派', '已验收']
const rank = { 高: 0, 普通: 1, 低: 2 }
const phases = {
  waiting: { group: 0, label: '等你答复', icon: AlertCircle },
  paused: { group: 0, label: '待继续', icon: CircleDashed },
  review: { group: 0, label: '待验收', icon: ClipboardCheck },
  follow: { group: 0, label: '待跟进', icon: AlertCircle },
  live: { group: 1, label: '执行中', icon: CirclePlay },
  draft: { group: 2, label: '待委派', icon: CircleDashed },
  accepted: { group: 3, label: '已验收', icon: CheckCheck },
}
function phase(task: Task) {
  if (activeRun(task)) return 'live'
  if (task.acceptedAt) return 'accepted'
  if (task.board.some(e => e.kind === 'question' && !e.answer)) return 'waiting'
  if (task.board.some(e => e.kind === 'question' && !e.continuationId)) return 'paused'
  if (!task.runs.length) return 'draft'
  return task.runs[0].status === 'succeeded' && task.runs[0].agentId ? 'review' : 'follow'
}

export function Status({ task }: { task: Task }) {
  const kind = phase(task)
  const { icon: Icon, label } = phases[kind]
  return <span className={'state ' + kind}><Icon/>{label}</span>
}

function priority(a: Task, b: Task) {
  return rank[a.priority] - rank[b.priority] || b.id - a.id
}

function Row({ task, desk }: { task: Task; desk: Desk }) {
  const run = activeRun(task) ?? task.runs.find(r => r.id === task.acceptedRunId) ?? task.runs[0]
  const project = desk.projects.find(p => p.id === task.projectId)
  const executor = run?.executor ?? desk.agents.find(a => a.id === task.agentId)?.name
  let progress = task.board.find(e => e.kind === 'question' && !e.continuationId)?.text ?? ''
  if (run?.status === 'running') progress = run.lastActivity || (run.sessionId ? '等待模型响应' : '准备会话')
  if (phase(task) === 'follow') {
    progress = run.agentId ? states[run.status] + ' · ' + (run.error || run.lastActivity || '检查后重新委派') : '旧版模拟样本'
  }
  if (phase(task) === 'review') progress = run.output.replace(/[#*_>`]/g, '').trim().split('\n')[0]
  return <>
    <div className="line rowtitle"><strong>{task.goal}</strong>
      {task.priority === '高' && <ArrowUp className="high" aria-label="高优先级"/>}
      {task.priority === '低' && <ArrowDown aria-label="低优先级"/>}
    </div>
    <div className="line rowmeta"><Status task={task}/><span className="cut">{project?.name ?? '未关联项目'}</span>
      {executor && <span className="cut">{executor}</span>}
      <span className="end">{run?.status === 'running' ? elapsed(run) : code(task.id)}</span>
    </div>
    {progress && <div className="progress cut" title={progress}>{progress}</div>}
  </>
}

type QueueProps = {
  desk: Desk
  list: Task[]
  base: string
  selected: number
  mobile: boolean
  children: (task: Task) => ReactNode
}

export function Queue({ desk, list, base, selected, mobile, children }: QueueProps) {
  const [query, search] = useState('')
  const [filter, setFilter] = useState(-1)
  const input = useRef<HTMLInputElement>(null)
  const match = query.toLowerCase().trim()
  const visible = list.filter(task => {
    if (filter !== -1 && phases[phase(task)].group !== filter) return false
    if (!match) return true
    const project = desk.projects.find(p => p.id === task.projectId)
    const planned = desk.agents.find(a => a.id === task.agentId)
    return [task.goal, code(task.id), project?.name, planned?.name, ...task.board.map(e => e.text),
      ...task.consultations.map(m => m.toName), ...task.runs.map(r => r.executor)]
      .some(value => value?.toLowerCase().includes(match))
  })
  const sections = groups.map((_, i) => visible.filter(t => phases[phase(t)].group === i).sort(priority))
  const ordered = sections.flat()
  const [initial] = useState(ordered[0]?.id)
  const current = visible.find(t => t.id === (selected || initial)) ?? ordered[0]
  const detail = mobile ? list.find(t => t.id === selected) : current
  const index = ordered.indexOf(current)
  useEffect(() => {
    if (mobile) return
    const keydown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing || document.querySelector('dialog[open]')) return
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement) return
      if (event.key === '/') { event.preventDefault(); input.current?.focus() }
      const next = event.key === 'j' ? ordered[index + 1] : event.key === 'k' ? ordered[index - 1] : undefined
      if (next) location.hash = `${base}/${next.id}`
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  })
  useEffect(() => {
    if (!mobile) document.querySelector('.queue .chosen')?.scrollIntoView({ block: 'nearest' })
  }, [current?.id, mobile])
  function clear() { search(''); setFilter(-1) }
  return <div className="split">
    <section className="queue work" aria-label="工作队列">
      <div className="line filters">
        <div className="line search"><Search/><input ref={input} aria-label="搜索任务" placeholder="搜索任务、项目或成员" value={query}
          onChange={e => search(e.target.value)} onKeyDown={e => {
            if (e.key === 'Escape') { search(''); e.currentTarget.blur() }
            if (e.key === 'Enter' && current) { location.hash = `${base}/${current.id}`; e.currentTarget.blur() }
          }}/>{query ? <button aria-label="清除搜索" onClick={() => search('')}><X/></button> : <kbd>/</kbd>}</div>
        <label className={'filter' + (filter < 0 ? '' : ' applied')} title="按状态筛选"><SlidersHorizontal/>
          <select aria-label="按状态筛选" value={filter} onChange={e => setFilter(Number(e.target.value))}>
            <option value={-1}>全部状态</option>{groups.map((name, i) => <option value={i} key={name}>{name}</option>)}
          </select>
        </label>
      </div>
      {filter !== -1 && <button className="clear" onClick={clear}>仅看{groups[filter]}<X/></button>}
      {sections.map((tasks, i) => tasks.length > 0 && <section key={i}>
        <h3 className="line"><span>{groups[i]}</span><small>{tasks.length}</small></h3>
        {tasks.map(t => <a key={t.id} href={'#' + base + '/' + t.id} className={detail === t ? 'chosen' : ''}>
          <Row desk={desk} task={t}/>
        </a>)}
      </section>)}
      {!current && <div className="empty">没有匹配的任务<button className="outline" onClick={clear}>清除筛选</button></div>}
      <small className="shortcuts"><kbd>J</kbd><kbd>K</kbd> 切换任务</small>
    </section>
    {detail ? children(detail) : !mobile && <div className="empty"><Search/>尝试其他项目或成员名称</div>}
  </div>
}
