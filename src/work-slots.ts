import { availableParallelism } from 'node:os'
import { Turns, type Ticket } from './turns.ts'

interface SlotStatus {
  queued: boolean
  position?: number
  lastProgressAt: string
  busy: number
  limit: number
}

type SlotRequest = Ticket & { exclusive?: readonly string[] }

interface Waiting extends Ticket {
  id: string
  exclusive: readonly string[]
  lastProgressAt: string
  signal: AbortSignal
  abort: () => void
  timeout: () => void
  resolve: () => void
}

interface Active {
  exclusive: readonly string[]
  lastProgressAt: string
  timeout: () => void
  timer: NodeJS.Timeout | undefined
}

function positiveInteger(value: number | string | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER) {
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= max ? n : fallback
}

export class WorkSlots {
  readonly #limit: number
  readonly #idleMs: number
  readonly #active = new Map<string, Active>()
  readonly #held = new Set<string>()
  readonly #queue = new Map<string, Waiting>()
  readonly #turns = new Turns()
  #positions?: Map<string, number>

  constructor(limit?: number, idleMs?: number) {
    this.#limit = positiveInteger(limit ?? process.env.SWITCHBOARD_SLOTS, Math.max(8, availableParallelism()))
    this.#idleMs = positiveInteger(idleMs ?? process.env.SWITCHBOARD_IDLE_MS, 20 * 60_000, 2_147_483_647)
  }

  acquire(id: string, request: number | SlotRequest, signal: AbortSignal, timeout: () => void): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason)
    if (this.#active.has(id) || this.#queue.has(id)) return Promise.reject(Error(`执行已在调度中：${id}`))
    const ticket: SlotRequest = typeof request === 'number' ? { account: String(request), urgency: 'commitment' } : request
    return new Promise<void>((resolve, reject) => {
      const abort = () => {
        this.#queue.delete(id)
        this.#positions = undefined
        reject(signal.reason)
      }
      this.#queue.set(id, { ...ticket, id, exclusive: ticket.exclusive ?? [], lastProgressAt: new Date().toISOString(),
        signal, abort, timeout, resolve })
      signal.addEventListener('abort', abort, { once: true })
      this.#fill()
    })
  }

  #fill() {
    this.#positions = undefined
    while (this.#active.size < this.#limit && this.#queue.size) {
      const ready = [...this.#queue.values()].filter(w => !w.signal.aborted && !w.exclusive.some(key => this.#held.has(key)))
      if (!ready.length) return
      const waiting = this.#turns.take(ready)
      waiting.signal.removeEventListener('abort', waiting.abort)
      this.#queue.delete(waiting.id)
      const { exclusive, timeout } = waiting
      for (const key of exclusive) this.#held.add(key)
      const run: Active = { exclusive, lastProgressAt: new Date().toISOString(), timeout, timer: undefined }
      this.#active.set(waiting.id, run)
      this.#arm(run)
      waiting.resolve()
    }
  }

  #arm(run: Active) {
    clearTimeout(run.timer)
    run.timer = setTimeout(() => {
      run.timer = undefined
      run.timeout()
    }, this.#idleMs).unref()
  }

  touch(id: string): void {
    const run = this.#active.get(id)
    if (!run) return
    run.lastProgressAt = new Date().toISOString()
    if (run.timer) this.#arm(run)
  }

  release(id: string): void {
    const run = this.#active.get(id)
    if (!run) return
    clearTimeout(run.timer)
    this.#active.delete(id)
    for (const key of run.exclusive) this.#held.delete(key)
    this.#fill()
  }

  inspect(id: string): SlotStatus | undefined {
    const capacity = { busy: this.#active.size, limit: this.#limit }
    const run = this.#active.get(id)
    if (run) return { queued: false, lastProgressAt: run.lastProgressAt, ...capacity }
    const waiting = this.#queue.get(id)
    if (!waiting) return
    if (!this.#positions) {
      this.#positions = new Map()
      const pending = [...this.#queue.values()]
      // Unknown release order or a changing deadline makes a single rank misleading.
      if (!pending.some(item => item.exclusive.length || item.deferUntil)) {
        const preview = this.#turns.preview()
        while (pending.length) {
          const next = preview.take(pending)
          this.#positions.set(next.id, this.#positions.size + 1)
          pending.splice(pending.indexOf(next), 1)
        }
      }
    }
    return { queued: true, position: this.#positions.get(id), lastProgressAt: waiting.lastProgressAt, ...capacity }
  }
}
