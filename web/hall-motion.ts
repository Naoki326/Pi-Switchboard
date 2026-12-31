import type { GuildMember, Station } from './guild.ts'

// Foot coordinates in % of the two paintings. Only this skin knows about the
// furniture. A blocked rectangle includes clearance for boots on either side.
export type Point = readonly [number, number]
type Block = readonly [number, number, number, number]
export const wide = {
  ratio: 941 / 1672, speed: 13, stroll: [72, 65],
  feet: {
    design: [35, 54], workshop: [61.8, 53], inspect: [34, 90], map: [42, 71],
    counter: [47, 45], rug: [69, 84], fire: [81, 92], bench: [54, 96], window: [24, 70],
  },
  blocks: [[45, 52, 61.5, 78], [75, 71, 100, 83], [64, 0, 100, 58], [0, 0, 33, 58], [0, 76, 33, 100], [36, 85, 46, 100]],
  mapLane: [39.5, 60, 46, 77],
  corners: [[47, 82], [35, 58], [39.2, 77.5], [44, 51], [64, 79], [44, 79], [62, 51], [63, 61], [74, 85], [35, 82], [34, 74]],
} as const
export type Place = keyof typeof wide.feet
export type Floor = {
  ratio: number
  speed: number // % of the scene width per second
  stroll: Point
  feet: Record<Place, Point>
  mapLane: Block
  blocks: readonly Block[]
  corners: readonly Point[]
}
export const portrait: Floor = {
  ratio: 1.5, speed: 26, stroll: [58, 64],
  feet: {
    design: [34, 35], workshop: [68, 35], inspect: [43, 82], map: [44, 58],
    counter: [80, 65], rug: [63, 79], fire: [86, 91], bench: [19, 48], window: [15, 69],
  },
  blocks: [[54, 42, 100, 61], [70, 73, 100, 83], [0, 0, 32, 33], [0, 70, 38, 100], [72, 0, 100, 35]],
  mapLane: [29, 46, 49, 67],
  corners: [[53, 40], [53, 63], [51, 58], [68, 70], [67, 85], [39, 69], [40, 76], [51, 73], [28, 69], [28, 58], [49, 85], [63, 86]],
}

const seats: Place[] = ['rug', 'bench', 'fire', 'window', 'counter', 'map', 'inspect', 'design', 'workshop']
const nearby: Record<Station | 'counter', Place[]> = {
  design: ['window', 'counter', 'map', 'workshop'], workshop: ['counter', 'map', 'design', 'rug'],
  inspect: ['counter', 'map', 'bench', 'rug'], map: ['counter', 'window', 'bench', 'rug'],
  counter: ['map', 'bench', 'window', 'rug'],
}
const priority = { decision: 0, working: 1, waiting: 2, reported: 3, idle: 4 }
export type Destination = { place: Place; target: Place | 'rest'; home?: Place }
export type Roster = Map<number, Destination>

// Reserve the primary stations first, then retain previous seats. Poll order,
// renames and unrelated departures must not make everyone change seats.
export function arrange(members: GuildMember[], previous: Roster): Roster {
  const result: Roster = new Map()
  const free = new Set(seats)
  // Choose the cast before reserving stations, so an idle incumbent cannot
  // keep a working member in the alcove. Keep ID order for shared stations.
  const requests = members.toSorted((a, b) => priority[a.state] - priority[b.state] || a.agent.id - b.agent.id)
    .slice(0, seats.length)
    .map(m => ({ id: m.agent.id, target: m.state === 'reported' ? 'counter' as const : m.station }))
    .sort((a, b) => a.id - b.id)
  function take({ id, target }: typeof requests[number], place?: Place) {
    if (result.has(id) || !place || !free.delete(place)) return
    const home = target === 'rest' ? place : previous.get(id)?.home
    result.set(id, { place, target, home })
  }
  for (const r of requests) if (r.target !== 'rest' && previous.get(r.id)?.place === r.target) take(r, r.target)
  for (const r of requests) if (r.target !== 'rest') take(r, r.target)
  for (const r of requests) {
    const old = previous.get(r.id)
    if (old?.target === r.target) take(r, old.place)
  }
  for (const r of requests) {
    if (r.target !== 'rest') take(r, nearby[r.target].find(p => free.has(p)))
  }
  for (const r of requests) if (r.target === 'rest') take(r, previous.get(r.id)?.home)
  for (const r of requests) take(r, seats.find(p => free.has(p)))
  // Unrelated renders (including a rename or a fresh desk response) do not
  // invalidate the movement clock or pointer targets.
  if (result.size === previous.size && [...result].every(([id, seat]) => {
    const old = previous.get(id)
    return old?.place === seat.place && old.target === seat.target && old.home === seat.home
  })) return previous
  return result
}

// Segment/box intersection, including the edges. This also handles a turn
// requested between waypoints without going back to the last seat.
export function clear(floor: Floor, a: Point, b: Point) {
  return !floor.blocks.some(box => {
    let lo = 0, hi = 1
    for (const axis of [0, 1]) {
      const delta = b[axis] - a[axis]
      if (!delta) {
        if (a[axis] < box[axis] || a[axis] > box[axis + 2]) return false
        continue
      }
      const u = (box[axis] - a[axis]) / delta, v = (box[axis + 2] - a[axis]) / delta
      lo = Math.max(lo, Math.min(u, v))
      hi = Math.min(hi, Math.max(u, v))
    }
    return lo <= hi
  })
}
function distance(floor: Floor, a: Point, b: Point) {
  return Math.hypot(b[0] - a[0], (b[1] - a[1]) * floor.ratio)
}

// A passing member costs a detour, never a dead end. Predict foot positions
// only when picking a new route; a poll must not restart an existing walk.
export const pace = (id: number) => .88 + (id % 4) * .08
type Traffic = ReadonlyMap<number, Walker>
function passage(traffic: Traffic, floor: Floor, a: Point, b: Point, start: number, duration: number) {
  let cost = 0
  const width = floor === wide ? 8 : 16
  for (const [id, walker] of traffic) {
    const ghost = { ...walker, path: walker.path.slice() }
    advance(ghost, start * pace(id))
    const steps = Math.ceil(duration * 10)
    for (let i = 1; i <= steps; i++) {
      advance(ghost, duration * pace(id) / steps)
      const dx = a[0] + (b[0] - a[0]) * i / steps - ghost.at[0]
      const dy = a[1] + (b[1] - a[1]) * i / steps - ghost.at[1]
      const gap = Math.max(Math.abs(dx), Math.abs(dy) * floor.ratio * .7)
      if (gap < width) cost += (1 - gap / width) ** 2 * duration / steps * floor.speed * 8
    }
  }
  return cost
}

export function route(floor: Floor, start: Point, end: Point, traffic: Traffic = new Map(), tempo = 1): Point[] {
  if (!distance(floor, start, end)) return []
  // Give through traffic a small detour around the map reader. Keep this a
  // preference, not a wall: anyone standing there still needs a way out.
  const lane = { ...floor, blocks: [floor.mapLane] }
  const through = clear(lane, start, start) && clear(lane, end, end)
  const nodes = [start, end, ...floor.corners]
  const open = new Set(nodes)
  const paths = new Map<Point, { length: number; time: number; via: Point[] }>([[start, { length: 0, time: 0, via: [] }]])
  while (open.size) {
    let next: Point | undefined
    for (const p of open) {
      if (paths.has(p) && (!next || paths.get(p)!.length < paths.get(next)!.length)) next = p
    }
    if (!next) break
    const path = paths.get(next)!
    if (next === end) return path.via
    open.delete(next)
    for (const p of open) {
      const detour = through && !clear(lane, next, p) ? floor.speed : 0
      if (!clear(floor, next, p)) continue
      const d = distance(floor, next, p), duration = d / (tempo * floor.speed)
      const length = path.length + d + detour + passage(traffic, floor, next, p, path.time, duration)
      if (length < (paths.get(p)?.length ?? Infinity)) {
        paths.set(p, { length, time: path.time + duration, via: [...path.via, p] })
      }
    }
  }
  throw Error('大厅路径未连通')
}

export type Walker = {
  floor: Floor
  at: Point
  goal: Point
  path: Point[]
  left: boolean
  stride: number
}
export function walk(floor: Floor, goal: Point, old?: Walker, traffic?: Traffic, tempo = 1): Walker {
  // Switching paintings changes the entire coordinate system, not the task.
  if (!old || old.floor !== floor) return { floor, at: goal, goal, path: [], left: false, stride: 0 }
  if (goal === old.goal) return old
  const path = route(floor, old.at, goal, traffic, tempo)
  return { ...old, goal, path, left: path.length > 0 && path[0][0] < old.at[0] }
}
export function advance(w: Walker, seconds: number, options?: { paused: boolean; settle?: Point }) {
  if (options?.settle) {
    w.at = w.goal = options.settle
    w.path = []
    w.stride = 0
    w.left = false
    return
  }
  if (options?.paused) return
  let budget = w.floor.speed * seconds
  while (budget > 0 && w.path.length) {
    const p = w.path[0], d = distance(w.floor, w.at, p)
    const dx = p[0] - w.at[0], dy = p[1] - w.at[1]
    if (Math.abs(dx) > .01) w.left = dx < 0
    w.stride += Math.min(d, budget) / w.floor.speed
    if (d > budget) {
      w.at = [w.at[0] + dx * budget / d, w.at[1] + dy * budget / d]
      return
    }
    w.at = w.path.shift()!
    budget -= d
  }
}
