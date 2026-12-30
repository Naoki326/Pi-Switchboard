import { useLayoutEffect, useRef, useState } from 'react'
import type { SceneProps } from './guild-hall.tsx'
import type { GuildMember } from './guild.ts'
import { advance, arrange, pace, portrait, walk, wide, type Floor, type Place, type Roster, type Walker } from './hall-motion.ts'
import './pixel-hall.css'

function paint(spot: HTMLElement, w: Walker) {
  const [x, y] = w.at
  spot.style.left = x + '%'
  spot.style.top = y + '%'
  spot.style.zIndex = String(Math.round(y * 10))
  spot.dataset.moving = String(!!w.path.length)
  spot.dataset.direction = w.left ? 'left' : 'right'
  spot.style.setProperty('--step', String(Math.floor(w.stride * 8) % 4))
}

// Work in pixels so a short name can slip past a neighbour without moving
// the whole button. Measure once per layout, not on every animation frame.
function nameplates(root: HTMLElement, walkers: Map<number, Walker>) {
  const width = root.clientWidth, height = root.clientHeight
  const actors = Array.from(root.querySelectorAll<HTMLElement>('.spot'), spot => {
    const id = Number(spot.dataset.id)
    const label = spot.querySelector<HTMLElement>('.guild-name')!
    const idle = !!spot.querySelector('[data-state=idle]')
    return { spot, id, idle, body: spot.offsetHeight, half: spot.offsetWidth / 2,
      radius: label.offsetWidth / 2, line: label.offsetHeight, shift: 0 }
  })
  return () => {
    const bodies = actors.map(a => {
      const w = walkers.get(a.id)!
      return { x: width * w.at[0] / 100, y: height * w.at[1] / 100, seated: a.idle && !w.path.length }
    })
    const labels: { x: number; y: number; radius: number; line: number }[] = []
    actors.forEach((a, i) => {
      const { x, y, seated } = bodies[i]
      const { radius, line } = a
      const top = y - a.body * (seated ? .86 : 1.03) - line
      // Keep the previous side while passing, then slide back above the head.
      const blocked: { x: number; gap: number }[] = []
      bodies.forEach((b, j) => {
        if (j === i || top >= b.y - a.body * .12 || top + line <= b.y - a.body * .94) return
        blocked.push({ x: b.x, gap: radius + a.half * .8 })
      })
      for (const b of labels) if (top < b.y + b.line && top + line > b.y) {
        blocked.push({ x: b.x, gap: radius + b.radius + 2 })
      }
      // In a narrow gap allow the edges to overlap before covering a centre.
      let center = x
      for (const clearance of [1, .8, .65]) {
        const options = [x, ...blocked.flatMap(b => [b.x - b.gap * clearance, b.x + b.gap * clearance])]
          .filter(p => p >= radius && p <= width - radius && Math.abs(p - x) <= a.body * 1.15 &&
            blocked.every(b => Math.abs(p - b.x) + .01 >= b.gap * clearance))
        if (options.length) {
          const prior = x + a.shift
          center = options[0] === x ? x : options.sort((l, r) => Math.abs(l - prior) - Math.abs(r - prior))[0]
          break
        }
      }
      a.shift = center - x
      labels.push({ x: center, y: top, radius, line })
      a.spot.style.setProperty('--name-shift', `${a.shift}px`)
    })
  }
}

// One clock for the entire painting. Preserve strides, current positions and
// idle deadlines across desk refreshes, even when the list changes order.
function useWalkers(root: React.RefObject<HTMLDivElement | null>, floor: Floor, places: Roster, reduced: boolean) {
  const motion = useRef(new Map<number, Walker>())
  const stroll = useRef<{ id: number; due: number }>(undefined)
  useLayoutEffect(() => {
    const hall = root.current!
    const nodes = new Map(Array.from(hall.querySelectorAll<HTMLElement>('.spot'), el => [Number(el.dataset.id), el]))
    const actors = new Map<number, Walker>()
    const ids = [...nodes.keys()].sort((a, b) => a - b)
    const guest = reduced ? undefined : ids.find(id => {
      const seat = places.get(id)!
      return seat.place === 'rug' && seat.target === 'rest'
    })
    if (stroll.current?.id !== guest) stroll.current = undefined
    // Reserve unchanged paths first, then let new departures route around them.
    for (const id of ids) {
      const old = motion.current.get(id)
      if (!reduced && old?.floor === floor && (old.goal === floor.feet[places.get(id)!.place] ||
        (id === guest && old.goal === floor.stroll))) actors.set(id, old)
    }
    for (const id of ids) if (!actors.has(id)) {
      const old = reduced ? undefined : motion.current.get(id)
      actors.set(id, walk(floor, floor.feet[places.get(id)!.place], old, actors, pace(id)))
    }
    motion.current = actors
    let layout = nameplates(hall, actors)
    const observer = new ResizeObserver(() => { layout = nameplates(hall, actors); layout() })
    observer.observe(hall)
    for (const name of hall.querySelectorAll('.guild-name')) observer.observe(name)
    let frame = 0, timer = 0, last = performance.now()
    function tick(now: number) {
      const elapsed = Math.max(0, Math.min(.08, (now - last) / 1000))
      last = now
      let moving = false
      for (const [id, actor] of actors) {
        let w = actor
        advance(w, elapsed * pace(id))
        if (!w.path.length && id === guest) {
          if (w.goal === floor.stroll) w = walk(floor, floor.feet.rug, w)
          else {
            stroll.current ??= { id, due: now + 9000 + id % 5 * 1100 }
            if (now >= stroll.current.due) {
              w = walk(floor, floor.stroll, w)
              stroll.current = undefined
            }
          }
          actors.set(id, w)
        }
        paint(nodes.get(id)!, w)
        moving ||= !!w.path.length
      }
      layout()
      if (moving) frame = requestAnimationFrame(tick)
      else if (stroll.current) timer = window.setTimeout(() => tick(performance.now()), Math.max(1, stroll.current.due - now))
    }
    tick(last)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      clearTimeout(timer)
    }
  }, [root, floor, places, reduced])
}

function sprite(member: GuildMember) {
  return <span className="actor" data-costume={(member.agent.id - 1) % 4} aria-hidden="true"/>
}

// A sealed reply travels only along a known successful report → parent link.
// Don't manufacture a recipient from the nearest person, name or job title.
function reply(member: GuildMember, floor: Floor, places: Roster, from: Place) {
  if (member.state !== 'reported') return null
  const report = member.activities.find(a => a.kind === 'reported')
  const to = report?.recipientId && places.get(report.recipientId)?.place
  if (!to || to === from) return null
  const [x, y] = floor.feet[from], [tx, ty] = floor.feet[to]
  return <i key={report.href} className="hall-letter" aria-hidden="true" style={{
    translate: `${tx - x}cqw ${(ty - y) * floor.ratio}cqw`,
  }}/>
}

export function PixelHall({ members, character }: SceneProps) {
  const hall = useRef<HTMLDivElement>(null)
  const [floor, changeFloor] = useState<Floor>(wide)
  const [reduced, reduce] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches)
  const previous = useRef<Roster>(new Map())
  const places = arrange(members, previous.current)
  useLayoutEffect(() => { previous.current = places })
  useLayoutEffect(() => {
    const root = hall.current!
    const media = matchMedia('(prefers-reduced-motion: reduce)')
    const preference = () => reduce(media.matches)
    const resize = () => changeFloor(getComputedStyle(root).getPropertyValue('--painting').trim() === 'portrait' ? portrait : wide)
    const observer = new ResizeObserver(resize)
    observer.observe(root)
    resize()
    media.addEventListener('change', preference)
    return () => {
      media.removeEventListener('change', preference)
      observer.disconnect()
    }
  }, [])
  useWalkers(hall, floor, places, reduced)
  // Re-inserting an existing button in DOM order drops pointer capture in
  // Chromium. A refreshed list must not move the pressed node under the user.
  const ordered = members.toSorted((a, b) => a.agent.id - b.agent.id)
  const extra = ordered.filter(m => !places.has(m.agent.id))
  return <>
    <div ref={hall} className="pixel-hall">
      <i className="firelight" aria-hidden="true"/>
      <i className="glint" aria-hidden="true"/>
      {ordered.map(m => {
        const seat = places.get(m.agent.id)
        if (!seat) return null
        return <div key={m.agent.id} data-id={m.agent.id} className="spot" data-place={seat.place}>
          {character(m, sprite(m))}
          {reply(m, floor, places, seat.place)}
        </div>
      })}
    </div>
    {!!extra.length && <div className="hall-gallery">{extra.map(m => character(m, sprite(m)))}</div>}
  </>
}
