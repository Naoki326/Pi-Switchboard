import { useState, type ComponentType, type ReactNode } from 'react'
import { ArrowUpRight, Clock, Coffee, Plus, Send, Sparkles, TriangleAlert } from 'lucide-react'
import { progressOf } from '../src/progress.ts'
import { Modal } from './forms.tsx'
import type { Activity, GuildMember } from './guild.ts'
import './guild-hall.css'

export type SceneProps = {
  members: GuildMember[]
  selected?: number
  character: (member: GuildMember, sprite?: ReactNode) => ReactNode
  empty?: ReactNode
}

const poses = {
  working: ['执行中', Sparkles], waiting: ['等反馈', Clock], decision: ['等你决定', TriangleAlert],
  reported: ['已回报', Send], idle: ['空闲', Coffee],
} as const

export function poseLabel(member: GuildMember): string {
  if (member.state === 'waiting') {
    const wait = member.activities.find(a => a.kind === 'waiting')
    if (wait && wait.label !== '等待反馈') return wait.label
  }
  return poses[member.state][0]
}

export function GuildHall({ members, decisions, selected, onSelect, Scene, add, memory }: {
  members: GuildMember[]
  decisions: Activity[]
  selected?: number
  onSelect: (id: number) => void
  Scene: ComponentType<SceneProps>
  add?: () => void
  memory?: { panorama?: boolean; zones?: boolean }
}) {
  const [open, showDecisions] = useState(false)
  const [panorama, unfold] = useState(memory?.panorama ?? false)
  const [zones, showZones] = useState(memory?.zones ?? false)

  function character(member: GuildMember, sprite?: ReactNode) {
    const { agent, name, state, activities, workCount: count } = member
    const label = poseLabel(member)
    const [, Icon] = poses[state]
    const waiting = state === 'working' && activities.find(a => a.kind === 'waiting')
    const alert = state !== 'decision' && (activities.some(a => a.kind === 'decision') ||
      member.responsibilities.some(task => progressOf(task).phase === '待答复'))
    const review = state === 'working' && member.responsibilities.some(task =>
      task.ownerAgentId === agent.id && progressOf(task).phase === '待你选择')
    const description = [name, label, waiting && `另有${waiting.label}`, alert && '另有待决问题',
      review && '另有待你选择的事项', count > 1 && `${count} 项`].filter(Boolean).join(' · ')
    return <button key={agent.id} type="button" className={sprite ? 'guild-character' : 'guild-character alcove-pill'}
      data-state={state} aria-current={agent.id === selected} aria-label={description} title={description}
      onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)} onClick={() => onSelect(agent.id)}>
      <span className="guild-name">
        <span className="guild-status" aria-label={label}>{sprite ? <Icon/> : null}</span>
        <b>{name}</b>{!sprite && ` · ${label}`}
        {count > 1 && <span className="guild-count">×{count}</span>}
      </span>
      {sprite}
      {(alert || waiting || review) && <span className="guild-alert" data-urgent={alert}>!</span>}
    </button>
  }

  return <section className="guild" aria-label="公会大厅" data-unfolded={panorama} data-show-zones={zones}>
    <div className="guild-top">
      <h2 className="guild-plaque">公会大厅<span> · {members.length} 人在册</span></h2>
      <div className="guild-top-tools">
        {!!decisions.length && <button type="button" className="guild-decision-btn" aria-haspopup="dialog"
          onClick={() => showDecisions(true)}>等你决定 · {decisions.length}</button>}
        <button type="button" className="guild-fold-btn" aria-expanded={panorama} onClick={() => {
          if (memory) memory.panorama = !panorama
          unfold(!panorama)
        }}>{panorama ? '切换横版全景' : '切换竖版全景'}</button>
      </div>
    </div>
    <Scene members={members} selected={selected} character={character} empty={!members.length &&
      <div className="guild-empty-overlay"><div className="guild-empty-card">
        <h3>公会大厅静候入驻</h3>
        <p>炉火已燃，当前尚无协作成员。添加第一位成员后即可指派工作或发起独立咨询。</p>
        {add && <button type="button" className="primary" onClick={add}><Plus/>添加第一位成员</button>}
      </div></div>}/>
    <div className="guild-foot">
      <span className="guild-legend">工位语义：沙盘统筹 · 工坊执行 · 核验台 · 柜台回报 · 炉边休整（悬停人物即驻足）</span>
      <span className="guild-short-legend">沙盘 · 工坊 · 核验 · 柜台 · 休整</span>
      <button type="button" className="guild-zones-btn" aria-pressed={zones} onClick={() => {
        if (memory) memory.zones = !zones
        showZones(!zones)
      }}>{zones ? '隐藏工位坐标' : '显示工位坐标'}</button>
    </div>
    {open && <Modal title="等你决定" close={() => showDecisions(false)}>
      <div className="guild-decisions">
        {decisions.map((a, i) => <a key={a.href + i} href={a.href}>
          <strong>{a.label}</strong><ArrowUpRight/>
          <span>{a.title}</span>
          {a.owner && <small>负责人：{a.owner}</small>}
          {a.detail && <span>{a.detail}</span>}
          {a.next && <small>{a.next}</small>}
        </a>)}
        {!decisions.length && '暂无待决问题'}
      </div>
    </Modal>}
  </section>
}
