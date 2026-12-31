import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, Plus } from 'lucide-react'
import type { Agent, Desk, Task } from '../src/model.ts'
import { selected as defaultPreset } from '../src/choices.ts'
import { progressOf } from '../src/progress.ts'
import { isStage } from '../src/delivery-facts.ts'
import { guild, type Envelope, type GuildMember } from './guild.ts'
import { GuildHall, poseLabel } from './guild-hall.tsx'
import { PixelHall } from './pixel-hall.tsx'
import { MemberDetail } from './member-detail.tsx'
import { CrewBar } from './crews.tsx'
import type { Chat } from './mail.tsx'
import { brief } from './today.tsx'
import { mailStatus } from './work.ts'
import './team.css'

export type TeamActions = {
  add: () => void
  edit: (agent: Agent) => void
  profile: (agent: Agent) => void
  remove: (agent: Agent) => void
}

type Position = { y: number; focus?: string }
export type TeamMemory = {
  crewId?: number
  panorama?: boolean
  zones?: boolean
  detail?: { id: number; y: number; focus?: string; history?: boolean }
  filter?: Filter
  query?: string
  home?: Position
  manage?: Position
  member?: Position & { id: number }
  returnId?: number
}

type Props = {
  desk: Desk
  refresh: () => Promise<void>
  route?: string
  letters: Envelope[]
  openChat: (chat: Chat) => void
  actions: TeamActions
  memory: TeamMemory
  chatOpen: boolean
  returnToChat?: () => void
}

const mobile = window.matchMedia('(max-width: 819px)')

function describe(member: GuildMember, reviews: Map<number, string>, tasks: Map<number, Task>) {
  const { agent, activities, responsibilities, envelopes } = member
  const owned = responsibilities.filter(t => t.ownerAgentId === agent.id).length
  const participating = responsibilities.filter(t => t.participantIds.includes(agent.id)).length
  const working = activities.filter(a => a.kind === 'working' && a.execution && a.taskId != null)
  const reported = activities.filter(a => a.kind === 'reported' && a.execution)
  const waiting = activities.filter(a => a.kind === 'waiting')
  const decision = activities.some(a => a.kind === 'decision') || responsibilities.some(t => progressOf(t).phase === '待答复')
  const review = responsibilities.map(t => reviews.get(t.id)).find(Boolean)
  const assisting = activities.some(a => {
    if (!a.execution || a.taskId === undefined || a.execution === 'consultation') return false
    const task = tasks.get(a.taskId)
    return task && task.ownerAgentId !== agent.id && !task.participantIds.includes(agent.id)
  })
  const current = working[0] ?? waiting[0] ?? activities.find(a => a.kind === 'decision') ?? reported[0]
  const task = responsibilities[0]
  const progress = current ? [current.title, current.detail || current.next].filter(Boolean).join(' · ')
    : task ? `#${task.id} ${task.goal} · ${progressOf(task).description}` : activities.find(a => a.taskId)?.title
  const envelope = envelopes.find(e => e.status === 'running') ?? envelopes[0]
  const replying = activities.some(a => a.kind === 'working' && a.taskId === undefined)
  return { member, owned, participating, assisting, working, reported, waiting, decision, review, progress, envelope, replying }
}

type Row = ReturnType<typeof describe>
const filters = [
  { key: 'all', label: '全部', match: () => true },
  { key: 'working', label: '执行/已回报', match: (r: Row) => !!(r.working.length || r.reported.length) },
  { key: 'waiting', label: '待验收/等待', match: (r: Row) => !!(r.waiting.length || r.decision || r.review) },
  { key: 'owner', label: '负责工作', match: (r: Row) => r.owned > 0 },
  { key: 'idle', label: '空闲', match: (r: Row) => r.member.state === 'idle' && !r.decision && !r.review },
] as const
type Filter = typeof filters[number]['key']

function Portrait({ member }: { member: GuildMember }) {
  return <span className="team-portrait" aria-hidden="true">
    <span data-costume={(member.agent.id - 1) % 4}/><i className="team-dot" data-pose={member.state}/>
  </span>
}

function Badges({ row }: { row: Row }) {
  const { member, owned, participating, assisting, decision, review, working, waiting, reported, envelope } = row
  return <span className="roster-badges">
    {owned > 0 && <span className="team-pill outline">负责推进 {owned}</span>}
    {participating > 0 && <span className="team-pill outline">持续参与 {participating}</span>}
    {assisting && <span className="team-pill outline">临时协助</span>}
    {decision && <span className="team-pill decision">等你决定</span>}
    {review && <span className="team-pill waiting">{review}</span>}
    {working.map((item, i) => <span key={i} className="team-pill working">{item.label}</span>)}
    {waiting.map((item, i) => <span key={i} className="team-pill waiting">{item.label}</span>)}
    {reported.map((item, i) => <span key={i} className="team-pill reported">
      {item.execution === 'assignment' ? '分工已回报（待负责人核对）' : item.label}
    </span>)}
    {envelope && <span className="team-pill">单独聊聊 · {row.replying ? '回信中' : mailStatus[envelope.status]}</span>}
    {!owned && !participating && member.state === 'idle' && !envelope && <span className="team-pill">空闲</span>}
  </span>
}

function Ledger({ rows, actions, openChat }: { rows: Row[]; actions?: TeamActions; openChat: Props['openChat'] }) {
  return <section className="team-panel" aria-label="成员管理">
    {!rows.length ? <p className="team-empty">暂无成员</p> : <table className="team-ledger">
      <thead><tr><th>成员</th><th>职责定位</th><th>模型与服务商</th><th>能力预设</th><th>当前分工</th><th>操作</th></tr></thead>
      <tbody>{rows.map(({ member, owned, participating, working }) => {
        const { agent, name } = member
        const preset = defaultPreset(agent)
        const model = preset?.model ?? agent
        const href = '#agents/' + agent.id
        return <tr className="person" key={agent.id}>
          <td><a className="team-identity" href={href} data-focus={'name-' + agent.id}>
            <Portrait member={member}/><span><b>{name}</b><small>{poseLabel(member)}</small></span>
          </a></td>
          <td>{agent.role}</td>
          <td><span>{model.model}</span><small>{model.provider}</small></td>
          <td>{agent.presets?.length ?? 0} 套预设 · 默认：{preset?.name ?? '成员基础'}</td>
          <td><div className="roster-badges">
            <span className="team-pill outline">负责 {owned}</span><span className="team-pill outline">参与 {participating}</span>
            <span className={'team-pill' + (working.length ? ' working' : '')}>执行中 {working.length}</span>
          </div></td>
          <td><div className="team-cell-actions">
            <a href={href} data-focus={'detail-' + agent.id}>详情</a>
            <button onClick={() => openChat({ kind: 'person', id: agent.id })}>单独聊聊</button>
            {actions && <>
              <button aria-label="编辑 Agent" onClick={() => actions.edit(agent)}>编辑</button>
              <button aria-label="能力与预设" onClick={() => actions.profile(agent)}>预设</button>
              <button aria-label="删除 Agent" className="danger" onClick={() => actions.remove(agent)}>删除</button>
            </>}
          </div></td>
        </tr>
      })}</tbody>
    </table>}
  </section>
}

function select(id: number) { location.hash = 'agents/' + id }

export function Team({ desk, refresh, route, letters, openChat, actions, memory, chatOpen, returnToChat }: Props) {
  const root = useRef<HTMLElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const [crewId, setCrewId] = useState(memory.crewId)
  const [query, setQuery] = useState(memory.query ?? '')
  const [filter, setFilter] = useState<Filter>(memory.filter ?? 'all')
  const [narrow, setNarrow] = useState(mobile.matches)
  const manage = route === 'manage'
  const editable = desk.practice !== 'active'
  const { members: people, decisions: allDecisions } = guild(desk, letters)
  const current = people.find(m => m.agent.id === Number(route))
  const id = current?.agent.id
  const covered = narrow && !!current
  const crews = desk.crews ?? []
  const crew = manage ? undefined : crews.find(c => c.id === crewId && (id === undefined || c.members.some(m => m.agentId === id)))
  const duties = new Map(crew?.members.map(m => [m.agentId, m.duty]))
  const members = crew ? people.filter(m => duties.has(m.agent.id)) : people
  const work = crew && new Set(members.flatMap(m => [...m.responsibilities.map(t => t.id), ...m.activities.map(a => a.taskId)]))
  const decisions = work ? allDecisions.filter(a => a.taskId !== undefined && work.has(a.taskId)) : allDecisions
  const reviews = new Map(brief(desk.tasks).review.filter(({ task }) => !work || work.has(task.id)).map(({ task, run }) =>
    [task.id, isStage(run) ? '阶段成果待你核对' : '成果待你验收']))
  const tasks = new Map(desk.tasks.map(t => [t.id, t]))
  const rows = members.map(m => describe(m, reviews, tasks))
  const match = filters.find(f => f.key === filter)!.match
  const term = query.trim().toLowerCase()
  const visible = rows.filter(row => {
    const { name, agent } = row.member
    return match(row) && [name, agent.role, agent.model, agent.provider, duties.get(agent.id) ?? ''].some(s => s.toLowerCase().includes(term))
  })
  function clearFilters() {
    setQuery(memory.query = '')
    setFilter(memory.filter = 'all')
  }
  function reset() {
    clearFilters()
    search.current?.focus()
  }
  function chooseCrew(next?: number) {
    setCrewId(memory.crewId = next)
    clearFilters()
    if (route) location.hash = 'agents'
  }

  useEffect(() => {
    const resize = () => setNarrow(mobile.matches)
    mobile.addEventListener('change', resize)
    return () => mobile.removeEventListener('change', resize)
  }, [])

  useLayoutEffect(() => {
    const node = root.current!
    const hash = location.hash
    if (!manage) memory.returnId = id
    const restore = manage ? memory.manage : id === undefined ? memory.home : memory.member?.id === id ? memory.member : undefined
    const position = restore ?? { y: 0 }
    if (manage) memory.manage = position
    else if (id === undefined) memory.home = position
    else memory.member = { id, ...position }
    if (restore) window.scrollTo(0, restore.y)
    if (id === undefined && restore?.focus) {
      node.querySelector<HTMLElement>(`[data-focus="${CSS.escape(restore.focus)}"]`)?.focus({ preventScroll: true })
    }
    if (id !== undefined && !restore && !mobile.matches && node.clientWidth < 980) {
      node.querySelector('.member-detail')?.scrollIntoView({ block: 'start' })
    }
    function scroll() {
      if (location.hash !== hash) return
      if (id !== undefined && memory.member) memory.member.y = window.scrollY
      else position.y = window.scrollY
    }
    window.addEventListener('scroll', scroll)
    return () => window.removeEventListener('scroll', scroll)
  }, [manage, id, memory])

  useEffect(() => {
    if (manage) return
    function move(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey ||
        root.current?.closest('[inert]') || document.querySelector('dialog[open], :popover-open')) return
      const target = e.target as HTMLElement
      if (target.closest('.companion, textarea, select, [contenteditable]')) return
      const searching = target === search.current
      if (searching && e.key === 'Enter' && visible.length) {
        e.preventDefault()
        select(visible[0].member.agent.id)
        return
      }
      if (target.closest('input')) return
      if (e.key === '/' && !covered) {
        e.preventDefault()
        search.current?.focus()
        return
      }
      if (!visible.length || !['j', 'k', 'ArrowDown', 'ArrowUp'].includes(e.key)) return
      e.preventDefault()
      const direction = e.key === 'j' || e.key === 'ArrowDown' ? 1 : -1
      const index = visible.findIndex(r => r.member.agent.id === id)
      const next = index < 0 ? (direction > 0 ? 0 : visible.length - 1) : (index + direction + visible.length) % visible.length
      select(visible[next].member.agent.id)
    }
    window.addEventListener('keydown', move)
    return () => window.removeEventListener('keydown', move)
  }, [manage, covered, id, visible])

  const back = members.some(m => m.agent.id === memory.returnId) ? '#agents/' + memory.returnId : '#agents'
  return <section ref={root} className="team" onFocusCapture={event => {
    const position = manage ? memory.manage : id === undefined ? memory.home : undefined
    if (position) position.focus = event.target.dataset.focus
  }}>
    <div className="team-head" data-manage={manage} inert={covered}>
      <div>
        <h1>{manage ? '成员管理台账' : '团队'}</h1>
        <div className="team-pulse">
          <span><b>{rows.length}</b> 位协作者</span>
          {!manage && <>
            <span><i className="team-dot" data-pose="working"/>{rows.filter(r => r.working.length).length} 人执行中</span>
            <span><i className="team-dot" data-pose="decision"/><b>{decisions.length}</b> 项等你决定</span>
            <span><i className="team-dot" data-pose="waiting"/><b>{reviews.size}</b> 份成果待你核对</span>
          </>}
        </div>
      </div>
      <div className="team-head-actions">
        {manage ? <a href={back}><ArrowLeft/>返回团队大厅</a> : <a href="#agents/manage" data-focus="manage">成员管理</a>}
        {editable && <button className="primary" onClick={actions.add}><Plus/>添加成员</button>}
      </div>
    </div>
    {manage ? <Ledger rows={rows} actions={editable ? actions : undefined} openChat={openChat}/> : <>
      <div inert={covered}>
        <CrewBar crews={crews} crew={crew} people={people} editable={editable} choose={chooseCrew} refresh={refresh}/>
      </div>
      {route && !current && <p role="status" className="team-missing">找不到这位成员。<a href="#agents">返回团队名录</a></p>}
      {(!crew || members.length > 0) && <div className="stage-grid" data-has-detail={!!current}>
        <div className="stage-left" inert={covered}>
          <div className="hall-wrap">
            <GuildHall members={members} decisions={decisions} selected={id} onSelect={select} Scene={PixelHall}
              add={editable ? actions.add : undefined} memory={memory}/>
            {current && <div className="quick-strip" role="group" aria-label="快速切换成员">
              <small>快速切换</small>
              {members.slice(0, 8).map(m => <button key={m.agent.id} aria-current={id === m.agent.id} onClick={() => select(m.agent.id)}>
                <i className="team-dot" data-pose={m.state}/>{m.name}
              </button>)}
            </div>}
          </div>
          <section className="team-panel team-roster" aria-label="驻场成员名录">
            <h2>驻场名录</h2>
            <div className="roster-tools">
              <div className="roster-filters" role="group" aria-label="按状态筛选">
                {filters.map(f => <button key={f.key} data-filter={f.key} data-focus={f.key} aria-pressed={filter === f.key}
                  onClick={() => setFilter(memory.filter = f.key)}>{f.label} <span>({rows.filter(f.match).length})</span></button>)}
              </div>
              <div className="roster-search">
                <input type="search" id="roster-search" ref={search} aria-label="搜索成员" data-focus="search" value={query}
                  placeholder="搜索姓名、职责或模型" aria-keyshortcuts="/" onChange={e => setQuery(memory.query = e.target.value)}/>
                {(query || filter !== 'all') && <button className="quiet" onClick={reset}>重置</button>}
              </div>
            </div>
            {!visible.length ? <div className="team-empty">
              {rows.length ? <><p>没有符合条件的成员</p><button onClick={reset}>清除筛选条件</button></> : '暂无成员'}
            </div> : <ul className="roster-list">
              {visible.map(row => {
                const { name, agent } = row.member
                return <li key={agent.id} className="roster-row" data-selected={agent.id === id}>
                  <button className="roster-pick" aria-label={`查看 ${name} 详情`} aria-current={agent.id === id}
                    data-focus={'row-' + agent.id} onClick={() => select(agent.id)}>
                    <Portrait member={row.member}/>
                    <span className="roster-main">
                      <span className="roster-title"><b>{name}</b>{crew?.leadId === agent.id && <span className="team-pill reported">团队负责人</span>}<small>{agent.role}</small></span>
                      {duties.get(agent.id) && <span className="crew-duty">组内职责：{duties.get(agent.id)}</span>}
                      {row.progress && <span className="roster-sub">{row.progress}</span>}
                      <Badges row={row}/>
                    </span>
                  </button>
                  <button className="roster-consult" aria-label={`咨询 ${name}`} data-focus={'chat-' + agent.id}
                    onClick={() => openChat({ kind: 'person', id: agent.id })}>咨询</button>
                </li>
              })}
            </ul>}
          </section>
        </div>
        {current && <MemberDetail member={current} desk={desk} actions={actions} openChat={openChat}
          close={() => { location.hash = 'agents' }} memory={memory} chatOpen={chatOpen} returnToChat={returnToChat}/>}
      </div>}
    </>}
  </section>
}
