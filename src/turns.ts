import type { Investment } from './investment.ts'

export type Ticket = Pick<Investment, 'account' | 'urgency' | 'deferUntil'>

// Waiting accounts keep their place. A new account joins behind those already owed a turn.
class Rotation {
  order: string[] = []
  last?: string

  take<T extends Ticket>(ready: T[]): T {
    const heads = new Map<string, T>()
    for (const item of ready) if (!heads.has(item.account)) heads.set(item.account, item)
    const retained = new Set(this.order.filter(key => heads.has(key)))
    const fresh = [...heads.keys()].filter(key => !retained.has(key))
    this.order = [...retained, ...fresh.filter(key => key !== this.last)]
    if (this.last && heads.has(this.last)) this.order.push(this.last)
    this.last = this.order.shift()!
    return heads.get(this.last)!
  }
}

export class Turns {
  regular = new Rotation()
  urgent = new Rotation()
  advances = 0
  readonly burst: number

  constructor(burst = 1) {
    this.burst = burst
  }

  preview() {
    const copy = new Turns(this.burst)
    copy.advances = this.advances
    Object.assign(copy.urgent, this.urgent)
    Object.assign(copy.regular, this.regular)
    return copy
  }

  take<T extends Ticket>(ready: T[]): T {
    const now = Date.now()
    const urgent: T[] = [], commitments: T[] = [], background: T[] = []
    for (const item of ready) {
      if (item.urgency === 'interactive' || item.urgency === 'unblock' ||
          (item.deferUntil && Date.parse(item.deferUntil) <= now)) urgent.push(item)
      else if (item.urgency === 'background') background.push(item)
      else commitments.push(item)
    }
    const contended = commitments.length + background.length > 0
    if (urgent.length && (!contended || this.advances < this.burst)) {
      this.advances = contended ? this.advances + 1 : 0
      return this.urgent.take(urgent)
    }
    this.advances = 0
    return this.regular.take(commitments.concat(background))
  }
}
