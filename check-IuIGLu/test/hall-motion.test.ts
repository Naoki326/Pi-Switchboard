import test from 'node:test'
import assert from 'node:assert/strict'
import { guild, type GuildMember } from '../web/guild.ts'
import { advance, arrange, clear, portrait, route, walk, wide } from '../web/hall-motion.ts'

for (const floor of [wide, portrait]) {
  const screen = floor === wide ? '桌面' : '手机'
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
