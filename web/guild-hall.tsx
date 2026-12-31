import { useEffect, useState, type ComponentType, type ReactNode } from 'react'
import { ArrowUpRight, CheckCheck, Coffee, Hourglass, Sparkles, TriangleAlert } from 'lucide-react'
import type { Desk } from '../src/model.ts'
import type { Chat } from './mail.tsx'
import { Modal } from './forms.tsx'
import { guild, type Activity, type Envelope, type GuildMember } from './guild.ts'
import './guild-hall.css'

export type SceneProps = {
  members: GuildMember[]
  character: (member: GuildMember, sprite: ReactNode) => ReactNode
}

const poses = {
  working: ['执行中', Sparkles], waiting: ['等反馈', Hourglass], decision: ['等你决定', TriangleAlert],
  reported: ['已回报', CheckCheck], idle: ['空闲', Coffee],
} as const

function poseLabel(member: GuildMember) {
  if (member.state === 'waiting') {
    const wait = member.activities.find(a => a.kind === 'waiting')
    if (wait && wait.label !== '等待反馈') return wait.label
  }
  return poses[member.state][0]
}

function Activities({ items }: { items: Activity[] }) {
  return <div className="guild-activities">
    {items.map((a, i) => <a key={a.href + a.kind + i} href={a.href} data-kind={a.kind}>
      <strong>{a.label}</strong><ArrowUpRight/>
      <span>{a.title}</span>
      {a.owner && <small>负责人：{a.owner}</small>}
      {a.detail && <small>{a.detail}</small>}
      {a.next && <small>{a.next}</small>}
    </a>)}
  </div>
}

export function GuildHall({ desk, letters, Scene, openChat }: {
  desk: Desk
  letters?: Envelope[]
  Scene: ComponentType<SceneProps>
  openChat: (chat: Chat) => void
}) {
  const [selected, select] = useState<number | 'decisions'>()
  const { members, decisions } = guild(desk, letters)
  const current = members.find(m => m.agent.id === selected)
  useEffect(() => {
    if (typeof selected === 'number' && !current) select(undefined)
  }, [selected, current])
  function character(member: GuildMember, sprite: ReactNode) {
    const { agent, name, state, activities, workCount: count } = member
    const label = poseLabel(member)
    const [, Icon] = poses[state]
    const alert = activities.some(a => a.kind === 'decision')
    const waiting = state === 'working' && activities.find(a => a.kind === 'waiting')
    const description = [name, label, waiting && `另有${waiting.label}`, alert && state !== 'decision' && '另有待决问题', count > 1 && `${count} 项`].filter(Boolean).join(' · ')
    return <button key={agent.id} className="guild-character" data-state={state} aria-label={description} title={description}
      aria-haspopup="dialog" onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
      onClick={() => select(agent.id)}>
      <span className="guild-name">
        <b>{name}</b>{count > 1 && <span>×{count}</span>}
        <span className="guild-status" aria-label={label}><Icon/>{waiting && <Hourglass/>}</span>
      </span>
      {sprite}
      {alert && state !== 'decision' && <span className="guild-alert">!</span>}
    </button>
  }
  return <section className="guild" aria-label="公会大厅">
    <div className="guild-bar">
      <h2>公会大厅</h2>
      {decisions.length > 0 && <button aria-haspopup="dialog" onClick={() => select('decisions')}>
        <TriangleAlert/>等你决定 · {decisions.length}
      </button>}
    </div>
    <Scene members={members} character={character}/>
    <small>{members.length ? `共 ${members.length} 人 · 点选角色查看工作与最近活动` : '还没有成员入驻'}</small>
    {selected === 'decisions' && <Modal title="等你决定" close={() => select(undefined)}>
      {decisions.length ? <Activities items={decisions}/> : '暂无待决问题'}
    </Modal>}
    {current && <Modal title={current.name} close={() => select(undefined)}>
      <strong>{poseLabel(current)}</strong>
      {current.activities.length ? <Activities items={current.activities}/> : <p>暂无进行中的工作</p>}
      <div className="guild-actions">
        <button onClick={() => {
          select(undefined)
          openChat({ kind: 'person', id: current.agent.id })
        }}>单独聊聊</button>
        <a href={'#agents/' + current.agent.id}>成员管理与历史</a>
      </div>
    </Modal>}
  </section>
}
