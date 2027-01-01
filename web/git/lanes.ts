import type { GitCommit } from '../../src/git-workbench.ts'

export interface LaneRow {
  lane: number
  incoming: number[]
  through: number[]
  outgoing: number[]
}

// Each occupied slot is an edge waiting for its parent. Keep even edges with
// the same target separate until that commit, not just until the next row.
export function layoutLanes(log: Pick<GitCommit, 'id' | 'parents'>[]) {
  const pending: (string | null)[] = []
  function freeLane() {
    const slot = pending.indexOf(null)
    return slot < 0 ? pending.length : slot
  }

  let count = 0
  const rows: LaneRow[] = log.map(({ id, parents }) => {
    const incoming: number[] = []
    const through: number[] = []
    pending.forEach((target, slot) => {
      if (target === id) {
        incoming.push(slot)
        pending[slot] = null
      } else if (target !== null) through.push(slot)
    })

    const lane = incoming[0] ?? freeLane()
    const outgoing = parents.map((parent, index) => {
      const slot = index === 0 ? lane : freeLane()
      pending[slot] = parent
      return slot
    })
    count = Math.max(count, lane + 1, pending.length)
    return { lane, incoming, through, outgoing }
  })
  return { count, rows }
}
