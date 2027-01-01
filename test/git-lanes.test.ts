import assert from 'node:assert/strict'
import { test } from 'node:test'
import { layoutLanes } from '../web/git/lanes.ts'

const commit = (id: string, ...parents: string[]) => ({ id, parents })

test('empty and disconnected histories have no spurious links', () => {
  assert.deepEqual(layoutLanes([]), { count: 0, rows: [] })
  const { count, rows } = layoutLanes([commit('tip', 'base'), commit('other'), commit('base'), commit('root')])
  assert.equal(count, 2)
  assert.deepEqual(rows, [
    { lane: 0, incoming: [], through: [], outgoing: [0] },
    { lane: 1, incoming: [], through: [0], outgoing: [] },
    { lane: 0, incoming: [0], through: [], outgoing: [] },
    { lane: 0, incoming: [], through: [], outgoing: [] },
  ])
})

test('interleaved branches join only at their actual parent, then reuse lanes', () => {
  const { count, rows } = layoutLanes([
    commit('merge', 'first', 'second', 'third'), commit('third', 'base'),
    commit('first', 'base'), commit('second', 'base'), commit('base', 'old', 'side'),
    commit('side', 'old'), commit('old'),
  ])
  assert.equal(count, 3)
  assert.deepEqual(rows[0].outgoing, [0, 1, 2])
  assert.deepEqual(rows[1], { lane: 2, incoming: [2], through: [0, 1], outgoing: [2] })
  assert.deepEqual(rows[3], { lane: 1, incoming: [1], through: [0, 2], outgoing: [1] })
  assert.deepEqual(rows[4], { lane: 0, incoming: [0, 1, 2], through: [], outgoing: [0, 1] })
  assert.deepEqual(rows[6].incoming, [0, 1])
})

test('pagination preserves pending edges and matches full IDs with identical short hashes', () => {
  const a = 'a'.repeat(40)
  const b = 'a'.repeat(39) + 'b'
  const page = [commit('merge', a, b), commit('other', a)]
  const partial = layoutLanes(page)
  assert.deepEqual(partial.rows[1], { lane: 2, incoming: [], through: [0, 1], outgoing: [2] })
  const full = layoutLanes([...page, commit(b), commit(a)])
  assert.deepEqual(full.rows.slice(0, page.length), partial.rows)
  assert.deepEqual(full.rows[2].incoming, [1])
  assert.deepEqual(full.rows[3].incoming, [0, 2])
})
