import { availableParallelism } from 'node:os'
import { Turns, type Ticket } from './turns.ts'

interface SlotStatus {
  queued: boolean
  modelQueued?: boolean
  position?: number
  lastProgressAt: string
  busy: number
  limit: number
}

type SourceGate = { (): Promise<void> | undefined; reserve(): void; yield(): void; close(): void }
type SlotRequest = Ticket & { exclusive?: readonly string[]; sourceGate?: SourceGate }

interface Waiting extends SlotRequest {
  parked?: boolean
  id: string
  exclusive: readonly string[]
  lastProgressAt: string
  signal: AbortSignal
  abort: () => void
  reject: (error: unknown) => void
  timeout: () => void
  resolve: () => void
}

interface Active {
  sourceGate?: SourceGate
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
  readonly #devices = new Map<string, Turns>()
  readonly #queue = new Map<string, Waiting>()
  readonly #waking = new Set<Waiting>()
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
        signal, abort, timeout, resolve, reject })
      signal.addEventListener('abort', abort, { once: true })
      this.#fill()
    })
  }

  #next(ready: Waiting[]) {
    // Narrow contenders without reserving partial sets of devices. Only the admitted
    // run spends a turn, even if it needs both a device and an exclusive project.
    const proposed = new Map<string, Turns>()
    for (const key of new Set(ready.flatMap(w => w.exclusive))) {
      const group = ready.filter(w => w.exclusive.includes(key))
      if (!group.length) continue
      const turns = this.#devices.get(key)?.preview() ?? new Turns()
      const next = turns.take(group)
      proposed.set(key, turns)
      if (group.length > 1) ready = ready.filter(w => w === next || !w.exclusive.includes(key))
    }
    const selected = this.#turns.take(ready)
    for (const key of selected.exclusive) this.#devices.set(key, proposed.get(key)!)
    return selected
  }

  #eligible(w: Waiting) {
    if (w.signal.aborted || w.parked || w.exclusive.some(key => this.#held.has(key))) return false
    let wait: Promise<void> | undefined
    try { wait = w.sourceGate?.() }
    catch (error) { wait = Promise.reject(error) }
    if (!wait) return true
    w.parked = true
    wait.then(() => {
      if (this.#queue.get(w.id) !== w) return
      w.parked = false
      this.#waking.add(w)
      if (this.#waking.size === 1) queueMicrotask(() => {
        this.#fill()
        // A different job may now hold the device. Don't keep a grant while waiting for it.
        for (const item of this.#waking) if (this.#queue.get(item.id) === item) item.sourceGate?.yield()
        this.#waking.clear()
      })
    }, error => {
      if (this.#queue.get(w.id) !== w) return
      w.signal.removeEventListener('abort', w.abort)
      w.sourceGate?.close()
      this.#queue.delete(w.id)
      w.reject(error)
      this.#fill()
    })
    return false
  }

  #fill() {
    this.#positions = undefined
    while (this.#active.size < this.#limit && this.#queue.size) {
      const ready = [...this.#queue.values()].filter(w => this.#eligible(w))
      if (!ready.length) return
      const waiting = this.#next(ready)
      waiting.sourceGate?.reserve()
      waiting.signal.removeEventListener('abort', waiting.abort)
      this.#queue.delete(waiting.id)
      const { exclusive, timeout } = waiting
      for (const key of exclusive) this.#held.add(key)
      const run: Active = { exclusive, sourceGate: waiting.sourceGate, lastProgressAt: new Date().toISOString(), timeout, timer: undefined }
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
    run.sourceGate?.close()
    this.#active.delete(id)
    for (const key of run.exclusive) {
      this.#held.delete(key)
      if (!this.#queue.values().some(w => w.exclusive.includes(key))) this.#devices.delete(key)
    }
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
      if (!pending.some(item => item.exclusive.length || item.deferUntil || item.parked)) {
        const preview = this.#turns.preview()
        while (pending.length) {
          const next = preview.take(pending)
          this.#positions.set(next.id, this.#positions.size + 1)
          pending.splice(pending.indexOf(next), 1)
        }
      }
    }
    return { queued: true, modelQueued: waiting.parked || undefined, position: this.#positions.get(id), lastProgressAt: waiting.lastProgressAt, ...capacity }
  }
}
