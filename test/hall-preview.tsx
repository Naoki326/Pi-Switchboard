// Standalone, offline test entry. No application route imports this module.
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { snapshot } from './hall-sample.ts'
import '../web/app.css'
import { GuildHall } from '../web/guild-hall.tsx'
import { guild } from '../web/guild.ts'
import { Modal } from '../web/forms.tsx'
import { PixelHall } from '../web/pixel-hall.tsx'
import './hall-preview.css'

const scenes = [
  ['休息', '尚未开始分工', 2400],
  ['分工', '星河等反馈，三名成员开始分工', 7200],
  ['回报', '晨雾交回图纸，另两项仍在执行', 5700],
  ['待决', '星河提出问题，等待你的决定', 5400],
  ['收工', '只记录答复，不启动新执行', 0],
] as const

function Preview() {
  const [stage, select] = useState(0)
  const [playing, play] = useState(!matchMedia('(prefers-reduced-motion: reduce)').matches)
  const [round, reset] = useState(0)
  const [, description, delay] = scenes[stage]
  const [selected, choose] = useState<number>()
  const { members, decisions } = guild(snapshot(stage))
  const member = members.find(m => m.agent.id === selected)
  useEffect(() => {
    if (!playing || !delay) return
    const timer = setTimeout(() => select(stage + 1), delay)
    return () => clearTimeout(timer)
  }, [stage, playing, round, delay])
  function replay() {
    reset(round + 1)
    select(0)
    play(true)
  }
  return <main className="preview" onClickCapture={e => {
    const el = (e.target as HTMLElement).closest('a, button')
    if (el?.closest('.guild')) play(false)
    if (el?.matches('a')) {
      e.preventDefault()
      el.closest('dialog')?.setAttribute('data-sample', '离线样例 · ' + el.getAttribute('href'))
    }
  }}>
    <header><b>离线样例</b><span>{description}</span></header>
    <GuildHall key={round} members={members} decisions={decisions} Scene={PixelHall} selected={selected} onSelect={choose}/>
    {member && <Modal title={member.name} close={() => choose(undefined)}>
      {member.activities.map((a, i) => <p key={i}><a href={a.href}>{a.label} · {a.title}</a></p>)}
      <a href={'#agents/' + member.agent.id}>查看成员</a>
    </Modal>}
    <nav aria-label="样例事件">
      {scenes.map(([name], i) => <button key={name} aria-pressed={stage === i}
        onClick={() => { play(false); select(i) }}>{name}</button>)}
      <button className="play" onClick={replay}>重放</button>
    </nav>
    <p>点选角色查看活动 · 切换样例事件可改变目的地，重放可自动演示全程</p>
  </main>
}
createRoot(document.querySelector('#root')!).render(<Preview/>)
