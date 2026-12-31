import { availableParallelism } from 'node:os'

interface SlotStatus {
  queued: boolean
  position?: number
  lastProgressAt: string
  busy: number
  limit: number
}

interface Waiting {
  lastProgressAt: string
  signal: AbortSignal
  abort: () => void
  timeout: () => void
  resolve: () => void
}

interface Group {
  id: number
  runs: Map<string, Waiting>
}

interface Active {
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
  readonly #queue: Group[] = []
  #lastGroup?: number

  constructor(limit?: number, idleMs?: number) {
    this.#limit = positiveInteger(limit ?? process.env.SWITCHBOARD_SLOTS, Math.max(8, availableParallelism()))
    this.#idleMs = positiveInteger(idleMs ?? process.env.SWITCHBOARD_IDLE_MS, 20 * 60_000, 2_147_483_647)
  }

  acquire(id: string, group: number, signal: AbortSignal, timeout: () => void): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason)
    if (this.#active.has(id) || this.#queue.some(q => q.runs.has(id))) {
      return Promise.reject(Error(`执行已在调度中：${id}`))
    }
    let queue = this.#queue.find(q => q.id === group)
    if (!queue) {
      queue = { id: group, runs: new Map() }
      const last = this.#queue.at(-1)
      if (last && last.id === this.#lastGroup) this.#queue.splice(-1, 0, queue)
      else this.#queue.push(queue)
    }
    return new Promise<void>((resolve, reject) => {
      const abort = () => {
        queue.runs.delete(id)
        if (!queue.runs.size) this.#queue.splice(this.#queue.indexOf(queue), 1)
        reject(signal.reason)
      }
      queue.runs.set(id, { lastProgressAt: new Date().toISOString(), signal, abort, timeout, resolve })
      signal.addEventListener('abort', abort, { once: true })
      this.#fill()
    })
  }

  #fill() {
    while (this.#active.size < this.#limit && this.#queue.length) {
      const queue = this.#queue[0]
      const [id, waiting] = queue.runs.entries().next().value!
      waiting.signal.removeEventListener('abort', waiting.abort)
      if (waiting.signal.aborted) {
        waiting.abort()
        continue
      }
      queue.runs.delete(id)
      this.#queue.shift()
      if (queue.runs.size) this.#queue.push(queue)
      this.#lastGroup = queue.id
      const run: Active = { lastProgressAt: new Date().toISOString(), timeout: waiting.timeout, timer: undefined }
      this.#active.set(id, run)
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
    this.#fill()
  }

  inspect(id: string): SlotStatus | undefined {
    const capacity = { busy: this.#active.size, limit: this.#limit }
    const run = this.#active.get(id)
    if (run) return { queued: false, lastProgressAt: run.lastProgressAt, ...capacity }
    for (const [index, queue] of this.#queue.entries()) {
      const waiting = queue.runs.get(id)
      if (!waiting) continue
      let priorRounds = 0
      for (const key of queue.runs.keys()) {
        if (key === id) break
        priorRounds++
      }
      let position = 1
      for (const [i, group] of this.#queue.entries()) {
        const turnsBeforeRun = i < index ? priorRounds + 1 : priorRounds
        position += Math.min(group.runs.size, turnsBeforeRun)
      }
      return { queued: true, position, lastProgressAt: waiting.lastProgressAt, ...capacity }
    }
  }
}
