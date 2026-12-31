import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { SceneProps } from './guild-hall.tsx'
import type { GuildMember } from './guild.ts'
import { advance, arrange, pace, portrait, walk, wide, type Floor, type Place, type Roster, type Walker } from './hall-motion.ts'
import './pixel-hall.css'

const stations: Record<Place, string> = {
  map: '沙盘统筹', design: '绘图台', workshop: '开发工坊', inspect: '核验台', counter: '回报柜台',
  rug: '议事毯', fire: '炉边休整', bench: '长椅候场', window: '窗边阅读',
}

function motionPreference() {
  const media = matchMedia('(prefers-reduced-motion: reduce)')
  return {
    snapshot: () => media.matches,
    subscribe(notify: () => void) {
      media.addEventListener('change', notify)
      return () => media.removeEventListener('change', notify)
    },
  }
}

function paint(spot: HTMLElement, w: Walker, paused: boolean) {
  const [x, y] = w.at
  spot.style.left = x + '%'
  spot.style.top = y + '%'
  spot.style.zIndex = String(Math.round(y * 10))
  spot.dataset.moving = String(!paused && !!w.path.length)
  spot.dataset.travelling = String(!!w.path.length)
  spot.dataset.direction = paused ? 'front' : w.left ? 'left' : 'right'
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
      const top = y - a.body * (seated ? .87 : 1.03) - line
      // Keep the previous side while passing, then slide back above the head.
      const blocked: { x: number; radius: number }[] = []
      bodies.forEach((b, j) => {
        if (j === i || top >= b.y || top + line <= b.y - a.body) return
        blocked.push({ x: b.x, radius: a.half })
      })
      for (const b of labels) if (top < b.y + b.line && top + line > b.y) blocked.push(b)
      // Even at minimum clearance, neither target may cover the other's centre.
      let center = Math.max(radius, Math.min(width - radius, x))
      for (const clearance of [1, .6, .3, 0]) {
        const gap = (r: number) => Math.max(radius, r) + Math.min(radius, r) * clearance + 1
        const options = [x, ...blocked.flatMap(b => [b.x - gap(b.radius), b.x + gap(b.radius)])]
          .filter(p => p >= radius && p <= width - radius && (!clearance || Math.abs(p - x) <= a.body * 1.15) &&
            blocked.every(b => Math.abs(p - b.x) + .01 >= gap(b.radius)))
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
function useWalkers(root: React.RefObject<HTMLDivElement | null>, floor: Floor, places: Roster,
  hovered?: number, focused?: number) {
  const [preference] = useState(motionPreference)
  const reduced = useSyncExternalStore(preference.subscribe, preference.snapshot)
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
    const paused = (id: number) => id === hovered || id === focused
    function tick(now: number) {
      // MediaQueryList.matches changes before the browser dispatches change.
      const settle = preference.snapshot()
      if (settle) stroll.current = undefined
      const elapsed = Math.max(0, Math.min(.08, (now - last) / 1000))
      last = now
      let moving = false
      for (const [id, actor] of actors) {
        let w = actor
        advance(w, elapsed * pace(id), { paused: paused(id), settle: settle ? floor.feet[places.get(id)!.place] : undefined })
        if (!settle && !paused(id) && !w.path.length && id === guest) {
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
        paint(nodes.get(id)!, w, paused(id))
        moving ||= !paused(id) && !!w.path.length
      }
      layout()
      if (moving) frame = requestAnimationFrame(tick)
      else if (stroll.current && !paused(stroll.current.id)) {
        timer = window.setTimeout(() => tick(performance.now()), Math.max(1, stroll.current.due - now))
      }
    }
    tick(last)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      clearTimeout(timer)
    }
  }, [root, floor, places, reduced, preference, hovered, focused])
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

export function PixelHall({ members, character, selected, empty }: SceneProps) {
  const hall = useRef<HTMLDivElement>(null)
  const [floor, changeFloor] = useState<Floor>(wide)
  const [hovered, hover] = useState<number>()
  const [focused, focus] = useState<number>()
  const previous = useRef<Roster>(new Map())
  const places = arrange(members, previous.current)
  useLayoutEffect(() => {
    previous.current = places
    if (hovered !== undefined && !places.has(hovered)) hover(undefined)
    if (focused !== undefined && !places.has(focused)) focus(undefined)
  }, [places, hovered, focused])
  useLayoutEffect(() => {
    const root = hall.current!
    const release = () => { hover(undefined); focus(undefined) }
    const resize = () => changeFloor(getComputedStyle(root).getPropertyValue('--painting').trim() === 'portrait' ? portrait : wide)
    const observer = new ResizeObserver(resize)
    observer.observe(root)
    resize()
    window.addEventListener('blur', release)
    return () => {
      window.removeEventListener('blur', release)
      observer.disconnect()
    }
  }, [])
  useWalkers(hall, floor, places, hovered, focused)
  // Re-inserting an existing button in DOM order drops pointer capture in
  // Chromium. A refreshed list must not move the pressed node under the user.
  const ordered = members.toSorted((a, b) => a.agent.id - b.agent.id)
  const extra = ordered.filter(m => !places.has(m.agent.id))
  return <>
    <div className="pixel-hall-viewport">
      <div ref={hall} className="pixel-hall">
        <i className="firelight" aria-hidden="true"/>
        <i className="glint" aria-hidden="true"/>
        {Object.entries(floor.feet).map(([place, [x, y]]) => <span key={place} className="station-pin"
          style={{ left: `${x}%`, top: `${y}%` }}>{stations[place as Place]}</span>)}
        {ordered.map(m => {
          const id = m.agent.id
          const seat = places.get(id)
          if (!seat) return null
          return <div key={id} data-id={id} className="spot" data-place={seat.place} data-selected={selected === id}
            data-paused={hovered === id || focused === id}
            onPointerEnter={e => { if (e.pointerType === 'mouse') hover(id) }}
            onPointerDown={() => { focus(undefined); hover(id) }}
            onPointerLeave={() => hover(current => current === id ? undefined : current)}
            onLostPointerCapture={e => { if (e.pointerType !== 'mouse') hover(undefined) }}
            onPointerUp={e => { if (e.pointerType !== 'mouse') hover(undefined) }}
            onPointerCancel={() => hover(undefined)}
            onFocus={e => { if (e.target.matches(':focus-visible')) focus(id) }}
            onBlur={() => { focus(undefined); hover(current => current === id ? undefined : current) }}>
            {character(m, sprite(m))}
            {reply(m, floor, places, seat.place)}
          </div>
        })}
      </div>
      {empty}
    </div>
    {!!extra.length && <div className="hall-alcove">
      <span className="hall-alcove-label">侧廊轮值席 (+{extra.length})：</span>
      {extra.map(m => character(m))}
    </div>}
  </>
}
