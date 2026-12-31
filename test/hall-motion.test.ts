import test from 'node:test'
import assert from 'node:assert/strict'
import { guild, type GuildMember } from '../web/guild.ts'
import { advance, arrange, clear, portrait, route, walk, wide } from '../web/hall-motion.ts'

for (const floor of [wide, portrait]) {
  const screen = floor === wide ? '横版' : '竖版'
  test(`大厅运动 · ${screen} 驻足保留步态，取消驻足继续原路，减弱动态立即归位`, () => {
    const { fire, workshop, rug } = floor.feet
    const walker = walk(floor, workshop, walk(floor, fire))
    advance(walker, .3)
    const stopped = walker.at
    const stride = walker.stride
    advance(walker, 20, { paused: true })
    assert.deepEqual(walker.at, stopped)
    assert.equal(walker.stride, stride)
    advance(walker, .2)
    assert.notDeepEqual(walker.at, stopped)
    advance(walker, 10)
    assert.deepEqual(walker.at, workshop)
    const guest = walk(floor, floor.stroll, walk(floor, rug))
    advance(guest, .2)
    assert.notDeepEqual(guest.at, rug)
    advance(guest, 0, { paused: true, settle: rug })
    assert.deepEqual(guest.at, rug)
    assert.deepEqual(guest.goal, rug)
    assert.equal(guest.path.length, 0)
    advance(guest, 10)
    assert.deepEqual(guest.at, rug)
  })
  test(`大厅路径 · ${screen} 每对落点连通、绕障、途中改道`, () => {
    const points = Object.values(floor.feet)
    assert.ok(route(floor, floor.feet.fire, floor.feet.workshop).length > 1)
    for (const a of points) for (const b of points) {
      const walker = walk(floor, b, walk(floor, a))
      let last = a
      for (const p of walker.path) {
        assert.ok(clear(floor, last, p), `${last} → ${p}`)
        last = p
      }
      assert.deepEqual(last, b)
      advance(walker, .37)
      const midway = walker.at
      assert.equal(walk(floor, b, walker), walker, '重复刷新不重启步态')
      for (const destination of points) {
        const next = walk(floor, destination, { ...walker, path: walker.path.slice() })
        assert.deepEqual(next.at, midway)
        advance(next, 10)
        assert.deepEqual(next.at, destination)
        assert.equal(next.path.length, 0)
      }
    }
  })
}

test('大厅站位 · 保留共享岗位、增删改名、列表重排，超员不重复占位', () => {
  const agents = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, role: '设计', name: '同名', provider: 'lab', model: 'sample' }))
  const { members } = guild({ agents, tasks: [] })
  const idle = arrange(members.slice(0, 5), new Map())
  const busy = members.slice(0, 5).map((m): GuildMember => ({ ...m, state: 'working', station: 'design' }))
  const slots = arrange(busy, idle)
  assert.equal(slots.get(1)?.place, 'design')
  assert.equal(new Set([...slots.values()].map(s => s.place)).size, 5)
  busy[1].name = '新名字'
  assert.deepEqual(arrange(busy.toReversed(), slots), slots)
  const next = arrange([...busy.slice(0, 4), ...members.slice(5)], slots)
  for (const id of [1, 2, 3, 4]) assert.deepEqual(next.get(id), slots.get(id))
  assert.equal(next.has(5), false)
  assert.equal(new Set([...next.values()].map(s => s.place)).size, 9)
  const reported = arrange([{ ...busy[0], state: 'reported' }], slots)
  assert.equal(reported.get(1)?.place, 'counter')
  assert.equal(arrange([members[0]], reported).get(1)?.place, 'rug')
})

test('大厅轮值 · 同工位的执行、待决、等待与回报者优先于原有休整席', () => {
  const agents = Array.from({ length: 13 }, (_, i) => ({ id: i + 1, role: '设计', name: `成员${i}`, provider: 'lab', model: 'sample' }))
  const { members } = guild({ agents, tasks: [] })
  const before = arrange(members, new Map())
  const states = ['decision', 'working', 'waiting', 'reported'] as const
  const next = members.map((member, i): GuildMember => i < 9 ? member : { ...member, state: states[i - 9], station: 'design' })
  const floor = arrange(next, before)
  assert.equal(floor.size, 9)
  for (const id of [10, 11, 12, 13]) assert.ok(floor.has(id))
  assert.equal(floor.get(13)?.place, 'counter')
  assert.deepEqual(arrange(next.toReversed(), floor), floor)
})
