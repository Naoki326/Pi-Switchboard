import { AsyncLocalStorage } from 'node:async_hooks'
import { subscribe } from 'node:diagnostics_channel'
import type { DatabaseSync } from 'node:sqlite'
import type { IncomingHttpHeaders } from 'node:http'
import type { Dispatcher } from 'undici'
import { mergeMappedSources, outboundSource } from './outbound-source.ts'
import { reconciliation } from './outbound-reconcile.ts'
import { isSqliteBusy, retryLedgerWrite, sampleNow } from './sqlite-lock.ts'

export type RequestOwner = { kind: 'run' | 'mail' | 'trial' | 'extension'; id: string | number }
type Waiting = { attemptId: string; owner: RequestOwner; queuedAt: number }
type Attempt = {
  attemptId: string; requestId: string; source: string; queuedAt: number; sentAt: number | null; endedAt: number | null
  state: 'waiting' | 'sending' | 'sent' | 'finished' | 'unknown' | 'cancelled' | 'failed'
  status: number | null; remaining: number | null; reset: string | null; retryAt: number | null
}
type Pending = { item: Waiting; start: () => void; kind: 'admission' | 'http' | 'selected' }
type Admission = {
  source: string; item: Waiting; requestId: string; granted: boolean; dispose: () => void
}
const ownerKey = ({ kind, id }: RequestOwner) => `${kind}:${id}`
export type StreamReceipt = { onEnd?: (confirmed: boolean) => void }
const ledgers = new WeakMap<DatabaseSync, Outbound>()

// Observe Undici's actual absolute-form HTTP hop, after NO_PROXY selection.
// Its forward proxy wrapper converts 407 into a generic dispatch error.
const hop = new AsyncLocalStorage<{ forward: boolean; refused: boolean }>()
const forwarded = new WeakMap<object, { refused: boolean }>()
subscribe('undici:request:create', event => {
  const current = hop.getStore()
  if (!current) return
  const { request } = event as { request: { path: string } }
  if (!request.path.startsWith('http://')) return
  current.forward = true
  forwarded.set(request, current)
})
subscribe('undici:request:headers', event => {
  const { request, response } = event as { request: object; response: { statusCode: number } }
  const current = forwarded.get(request)
  if (current && response.statusCode === 407) current.refused = true
})

export function outbound(db: DatabaseSync) {
  let ledger = ledgers.get(db)
  if (!ledger) {
    ledger = new Outbound(db)
    ledgers.set(db, ledger)
  }
  return ledger
}

function retryTime(headers: IncomingHttpHeaders) {
  const now = Date.now()
  const value = headers['retry-after']
  const ms = headers['retry-after-ms']
  if (typeof value === 'string') {
    const time = /^\d+(?:\.\d+)?$/.test(value) ? now + Math.ceil(Number(value) * 1000) : Date.parse(value)
    if (Number.isSafeInteger(time) && time >= now) return time
  }
  if (typeof ms === 'string' && /^\d{1,12}$/.test(ms)) return now + Number(ms)
  return now + 1000
}

class Outbound {
  readonly #db: DatabaseSync
  readonly #limit: number
  readonly #receipts: ReturnType<typeof reconciliation>
  readonly explicitLimit = process.env.SWITCHBOARD_MODEL_LIMIT !== undefined
  readonly #queues = new Map<string, Pending[]>()
  readonly #admissions = new Map<string, Admission>()
  readonly #starting = new Map<string, string | null>() // null while an external lookup holds preparation open
  readonly #changes = new Map<string, Set<() => void>>()
  readonly #timers = new Map<string, NodeJS.Timeout>()
  choose = (_source: string, waiting: readonly Waiting[]) => waiting[0].attemptId

  constructor(db: DatabaseSync) {
    this.#db = db
    this.#limit = Number(process.env.SWITCHBOARD_MODEL_LIMIT ?? 8)
    if (!Number.isSafeInteger(this.#limit) || this.#limit < 1) throw Error('模型来源并发上限必须是正整数')
    db.exec(`CREATE TABLE IF NOT EXISTS outbound_attempts (
      attemptId TEXT PRIMARY KEY, requestId TEXT NOT NULL, kind TEXT NOT NULL, owner TEXT NOT NULL,
      source TEXT NOT NULL, state TEXT NOT NULL, queuedAt INTEGER NOT NULL, sentAt INTEGER, endedAt INTEGER,
      status INTEGER, providerRef TEXT, remaining INTEGER, reset TEXT, retryAt INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS outbound_sources (
      source TEXT PRIMARY KEY, label TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(6))))
    ) STRICT;
    INSERT OR IGNORE INTO outbound_sources(source) SELECT DISTINCT source FROM outbound_attempts;
    CREATE INDEX IF NOT EXISTS outbound_owner ON outbound_attempts(kind,owner);
    CREATE INDEX IF NOT EXISTS outbound_ref ON outbound_attempts(source,providerRef) WHERE providerRef IS NOT NULL;
    CREATE INDEX IF NOT EXISTS outbound_active ON outbound_attempts(source) WHERE state IN ('sending','sent','unknown');
    CREATE INDEX IF NOT EXISTS outbound_backoff ON outbound_attempts(source,retryAt) WHERE retryAt IS NOT NULL;
    UPDATE outbound_attempts SET state='unknown' WHERE state IN ('sending','sent');
    UPDATE outbound_attempts SET state='cancelled',endedAt=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE state='waiting'`)
    mergeMappedSources(db)
    this.#receipts = reconciliation(db, this.confirmEnd.bind(this))
  }

  #attempts(owner: RequestOwner) {
    return this.#db.prepare(`SELECT attemptId,requestId,source,state,queuedAt,sentAt,endedAt,status,remaining,reset,retryAt
      FROM outbound_attempts WHERE kind=? AND owner=? ORDER BY rowid`).all(owner.kind, String(owner.id)) as Attempt[]
  }

  history(owner: RequestOwner) {
    // Pi counts dispatches since its input check. A queued admission is not a dispatch yet.
    const staged = this.#admissions.get(ownerKey(owner))
    return this.#attempts(owner).filter(row => row.attemptId !== staged?.item.attemptId)
  }

  report(owner: RequestOwner) {
    const group = this.#db.prepare('SELECT label FROM outbound_sources WHERE source=?')
    return this.#attempts(owner).map(entry => {
      const recheck = entry.state === 'unknown' ? this.#receipts.condition(entry.source, entry.attemptId)
        : entry.state === 'waiting' ? this.#receipts.condition(entry.source) : undefined
      return { ...entry, source: String(group.get(entry.source)!.label), ...(recheck && { recheck }) }
    })
  }

  // Host-only. A provider adapter must independently verify terminal status before calling.
  confirmEnd(attemptId: string, source: string, providerRef: string) {
    if (URL.parse(source)?.origin !== source) return false
    source = outboundSource(source)
    const result = this.#db.prepare(`UPDATE outbound_attempts SET state='finished',endedAt=?
      WHERE attemptId=? AND source=? AND providerRef=? AND state='unknown'
      AND NOT EXISTS (SELECT 1 FROM outbound_attempts other WHERE other.source=outbound_attempts.source
        AND other.providerRef=outbound_attempts.providerRef AND other.attemptId<>outbound_attempts.attemptId)`)
      .run(Date.now(), attemptId, source, providerRef)
    if (result.changes) this.#pump(source)
    return !!result.changes
  }

  #enqueue(source: string, owner: RequestOwner, requestId: string) {
    const item = { attemptId: crypto.randomUUID(), owner, queuedAt: Date.now() }
    this.#db.prepare('INSERT INTO outbound_sources(source) VALUES(?) ON CONFLICT(source) DO NOTHING').run(source)
    this.#db.prepare(`INSERT INTO outbound_attempts(attemptId,requestId,kind,owner,source,state,queuedAt)
      VALUES(?,?,?,?,?,'waiting',?)`).run(item.attemptId, requestId, owner.kind, String(owner.id), source, item.queuedAt)
    return item
  }

  // Only the winner of the work-slot rotation can reserve the gap before the
  // first HTTP dispatch. Preparation alone is not an outbound attempt.
  reserve(source: string, owner: RequestOwner) {
    const key = ownerKey(owner)
    if (!this.#admissions.has(key)) this.#starting.set(key, source)
  }

  async lendAdmission<T>(owner: RequestOwner, lookup: () => Promise<T>) {
    const key = ownerKey(owner)
    const entry = this.#admissions.get(key)
    const source = entry?.granted ? entry.source : this.#starting.get(key)
    if (!source) return lookup()
    this.#starting.set(key, null)
    try {
      this.#pump(source)
      return await lookup()
    } finally {
      // Resume preparation, not a hard grant. Cancellation may have removed it.
      if (this.#starting.get(key) === null) this.#starting.set(key, source)
    }
  }

  #releaseStart(key: string) {
    const source = this.#starting.get(key)
    this.#starting.delete(key)
    if (source) queueMicrotask(() => this.#pump(source))
  }

  #changed(source: string, signal: AbortSignal) {
    const listeners = this.#changes.get(source) ?? new Set<() => void>()
    this.#changes.set(source, listeners)
    return new Promise<void>(resolve => {
      const wake = () => {
        listeners.delete(wake)
        if (!listeners.size) this.#changes.delete(source)
        signal.removeEventListener('abort', wake)
        resolve()
      }
      listeners.add(wake)
      signal.addEventListener('abort', wake, { once: true })
      if (listeners.size === 1) this.#pump(source)
    })
  }

  #capacity(source: string) {
    const used = this.#db.prepare(`SELECT count(*) AS n FROM outbound_attempts
      WHERE source=? AND state IN ('sending','sent','unknown')`).get(source)!
    let count = Number(used.n)
    for (const [key, entry] of this.#admissions) {
      if (entry.source === source && entry.granted && !this.#starting.has(key)) count++
    }
    if (count >= this.#limit) return 'full'
    for (const pending of this.#starting.values()) if (pending === source && ++count >= this.#limit) return 'preparing'
    return 'free'
  }

  // Contend with real outgoing requests before opening a workspace. Only the selected
  // first dispatch holds a place, and route consumes that same ticket exactly once.
  admit(source: string, owner: RequestOwner, signal: AbortSignal) {
    const key = ownerKey(owner)
    let entry = this.#admissions.get(key)
    if (entry?.granted) return
    if (!entry) {
      const capacity = this.#capacity(source)
      if (capacity === 'free') return
      if (capacity === 'preparing') return this.#changed(source, signal)
      const requestId = crypto.randomUUID()
      const item = this.#enqueue(source, owner, requestId)
      const stop = () => this.cancelAdmission(owner)
      signal.addEventListener('abort', stop, { once: true })
      entry = { item, source, requestId, granted: false, dispose: () => signal.removeEventListener('abort', stop) }
      this.#admissions.set(key, entry)
    }
    const ticket = entry
    return new Promise<void>(resolve => {
      const queue = this.#queues.get(source) ?? []
      this.#queues.set(source, queue)
      queue.push({ kind: 'admission', item: ticket.item, start: () => { ticket.granted = true; resolve() } })
      this.#pump(source)
    })
  }

  yieldAdmission(owner: RequestOwner) {
    const entry = this.#admissions.get(ownerKey(owner))
    if (!entry?.granted) return
    entry.granted = false
    this.#pump(entry.source)
  }

  cancelAdmission(owner: RequestOwner) {
    const key = ownerKey(owner)
    this.#releaseStart(key)
    const entry = this.#admissions.get(key)
    if (!entry) return
    this.#admissions.delete(key)
    entry.dispose()
    const queue = this.#queues.get(entry.source)
    const index = queue?.findIndex(p => p.item === entry.item) ?? -1
    if (index >= 0) queue!.splice(index, 1)
    this.#finish(entry.source, entry.item, 'cancelled', false)
  }

  #pump(source: string) {
    const queue = this.#queues.get(source) ?? []
    clearTimeout(this.#timers.get(source))
    this.#timers.delete(source)
    if (!queue.length && !this.#changes.has(source)) {
      this.#queues.delete(source)
      return
    }
    const recheck = this.#receipts.check(source)
    while (queue.length || this.#changes.has(source)) {
      const backoff = this.#db.prepare(`SELECT max(retryAt) AS until FROM outbound_attempts
        WHERE source=? AND retryAt IS NOT NULL`).get(source)!
      const wait = Number(backoff.until) - Date.now()
      if (wait > 0) {
        this.#timers.set(source, setTimeout(() => this.#pump(source), Math.min(wait, 2_147_483_647)))
        return
      }
      const capacity = this.#capacity(source)
      if (capacity !== 'preparing') {
        for (const wake of this.#changes.get(source) ?? []) wake()
        if (!queue.length) break
      }
      // Preparation limits competing work slots, not HTTP requests ready to send.
      const ready = capacity === 'preparing' ? queue.filter(p => p.kind !== 'admission') : queue
      if (capacity === 'full' || !ready.length) {
        if (recheck) this.#timers.set(source, setTimeout(() => this.#pump(source), 1000).unref())
        return
      }
      const selected = ready.find(p => p.kind === 'selected')?.item.attemptId ?? this.choose(source, ready.map(p => p.item))
      const index = queue.findIndex(p => p.item.attemptId === selected)
      if (index < 0) {
        if (!queue.length) break
        throw Error('所选模型请求不在等待队列中')
      }
      queue.splice(index, 1)[0].start()
    }
    this.#queues.delete(source)
  }

  // Retry only the ledger write. Until it commits the original reservation still counts.
  #finish(source: string, { attemptId, owner }: Waiting, state: Attempt['state'], refused: boolean, pending?: () => void) {
    const db = this.#db
    const endedAt = state === 'unknown' && !refused ? null : Date.now()
    const write = () => {
      pending?.()
      if (refused) {
        db.prepare("UPDATE outbound_attempts SET state='failed',status=407,sentAt=NULL,endedAt=? WHERE attemptId=?")
          .run(endedAt, attemptId)
      } else {
        db.prepare('UPDATE outbound_attempts SET state=?,endedAt=? WHERE attemptId=?').run(state, endedAt, attemptId)
      }
      queueMicrotask(() => this.#pump(source))
    }
    try {
      // A pending receipt already waited for the lock in record().
      if (pending) sampleNow(db, write)
      else write()
    } catch (error) {
      const warning = '模型出口收尾未能落账'
      if (isSqliteBusy(error)) retryLedgerWrite(db, ownerKey(owner), write, warning)
      else console.warn(warning)
      return error instanceof Error ? error : Error(warning)
    }
  }

  // One Pi stream may dispatch multiple HTTP attempts, including SDK retries.
  route(dispatcher: Dispatcher, owner: RequestOwner, signal?: AbortSignal, expires?: number, stream?: StreamReceipt) {
    let requestId: string = crypto.randomUUID()
    if (expires !== undefined) {
      const deadline = AbortSignal.timeout(Math.max(0, expires - Date.now()))
      signal = signal ? AbortSignal.any([signal, deadline]) : deadline
    }
    const db = this.#db
    let redirected = false
    let unknownResult = false
    let receiptFailure: Error | undefined
    return dispatcher.compose(next => (options, handler) => {
      // The SDK may retry an aborted response after the lock has already cleared.
      if (receiptFailure) throw receiptFailure
      if (redirected) throw Error('受管请求不跟随提供方重定向')
      const source = outboundSource(String(options.origin))
      const key = ownerKey(owner)
      this.#releaseStart(key)
      const entry = this.#admissions.get(key)
      const selected = entry?.granted && entry.source === source
      if (selected) {
        this.#admissions.delete(key)
        entry.dispose()
        requestId = entry.requestId
      } else if (entry) this.cancelAdmission(owner)
      const item = selected ? entry.item : this.#enqueue(source, owner, requestId)
      const { attemptId } = item
      const queue = this.#queues.get(source) ?? []
      this.#queues.set(source, queue)
      const wire = { forward: false, refused: false }
      let settled = false
      let sent = false
      let response: 'http' | 'unknown' | 'stream' | 'redirect' = 'http'
      let expectingResult = !!stream
      let connected: Dispatcher.DispatchController | undefined
      let waiting: Dispatcher.DispatchController | undefined
      let cancelled: Error | undefined
      const stop = () => cancel(signal!.reason)
      let pending: (() => void) | undefined
      function record(write: () => void) {
        try { write() }
        catch (error) {
          pending = write
          receiptFailure = error instanceof Error ? error : Error('模型出口记录失败')
          throw receiptFailure
        }
      }
      function markSent() {
        if (sent) return
        sent = true
        const sentAt = Date.now()
        record(() => db.prepare("UPDATE outbound_attempts SET state='sent',sentAt=? WHERE attemptId=?").run(sentAt, attemptId))
      }
      const finish = (state: Attempt['state']) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', stop)
        if (stream && state === 'unknown' && !wire.refused) unknownResult = true
        const failure = this.#finish(source, item, state, wire.refused, pending)
        receiptFailure ??= failure
        return receiptFailure
      }
      // The native result belongs only to the last attempt, never a previous retry.
      if (stream) {
        stream.onEnd?.(false)
        stream.onEnd = confirmed => {
          expectingResult = false
          // A rejected redirect can leave an unread, never-ending HTTP body.
          // The SDK has finished; stop that transport before releasing its slot.
          if (response === 'redirect' && !settled) connected?.abort(Error('受管请求不跟随提供方重定向'))
          if (response === 'stream') finish(confirmed && !receiptFailure ? 'finished' : 'unknown')
          if (receiptFailure) throw receiptFailure
        }
      }
      const start = AsyncLocalStorage.bind(() => {
        if (signal?.aborted || (expires !== undefined && Date.now() >= expires)) {
          finish('cancelled')
          handler.onResponseError?.(waiting ?? null!, signal?.reason ?? Error('单图传输已超时，禁止发送'))
          return
        }
        db.prepare("UPDATE outbound_attempts SET state='sending' WHERE attemptId=?").run(attemptId)
        hop.run(wire, () => next(this.#receipts.attach(attemptId, options), {
          onRequestStart(controller, context) {
            connected = controller
            if (cancelled) controller.abort(cancelled)
            else if (!waiting) handler.onRequestStart?.(controller, context)
          },
          onBodySent(chunk) { markSent(); handler.onBodySent?.(chunk) },
          onRequestSent() { markSent(); handler.onRequestSent?.() },
          onResponseStarted() { handler.onResponseStarted?.() },
          onResponseStart(controller, status, headers, message) {
            if (status === 202 || status === 504) response = 'unknown'
            else if (status >= 200 && status < 300) {
              // Pi may finish before the transport closes, or reject a clean EOF.
              if (stream) response = expectingResult ? 'stream' : 'unknown'
              else if (/^text\/event-stream(?:\s*;|$)/i.test(String(headers['content-type']))) response = 'unknown'
            }
            if ([301, 302, 303, 307, 308].includes(status) && headers.location) {
              redirected = true
              response = 'redirect'
            }
            const signals: IncomingHttpHeaders = wire.forward ? {} : headers
            const ref = signals['x-request-id'] ?? signals['request-id']
            const providerRef = typeof ref === 'string' && /^[\w.:-]{1,160}$/.test(ref) &&
              (signals['request-id'] === undefined || signals['request-id'] === ref) ? ref : null
            const count = signals['x-ratelimit-remaining-requests']
            const remaining = typeof count === 'string' && /^\d{1,15}$/.test(count) ? Number(count) : null
            const reset = signals['x-ratelimit-reset-requests']
            const refresh = typeof reset === 'string' && reset.length <= 48 &&
              /^(?=\d)(?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+(?:\.\d+)?s)?(?:\d+ms)?$/.test(reset) ? reset : null
            const retryAt = status === 429 ? retryTime(signals) : null
            record(() => db.prepare('UPDATE outbound_attempts SET status=?,providerRef=?,remaining=?,reset=?,retryAt=? WHERE attemptId=?')
              .run(status, providerRef, remaining, refresh, retryAt, attemptId))
            handler.onResponseStart?.(controller, status, headers, message)
          },
          onResponseData(controller, chunk) { handler.onResponseData?.(controller, chunk) },
          onResponseEnd(controller, trailers) {
            if (response !== 'stream') {
              const failure = finish(response === 'unknown' ? 'unknown' : 'finished')
              if (failure) return handler.onResponseError?.(controller, failure)
            }
            handler.onResponseEnd?.(controller, trailers)
          },
          onResponseError(controller, error) {
            if (settled) return
            if (response === 'redirect') finish('finished')
            else if (response !== 'stream') finish(sent ? 'unknown' : cancelled ? 'cancelled' : 'failed')
            handler.onResponseError?.(controller, error)
          },
        }))
      })
      function cancel(reason: Error) {
        if (cancelled) return
        cancelled = reason ?? new DOMException('请求已撤销', 'AbortError')
        if (connected) return connected.abort(cancelled)
        const i = queue.findIndex(p => p.item === item)
        if (i < 0) return
        queue.splice(i, 1)
        finish('cancelled')
        // Undici passes null for dispatch errors before a connection exists.
        handler.onResponseError?.(waiting ?? null!, cancelled)
      }
      queue.push({ item, start, kind: selected ? 'selected' : 'http' })
      if (signal?.aborted) stop()
      else if (unknownResult) cancel(Error('上一尝试的远端结果未知，禁止自动重发'))
      else {
        signal?.addEventListener('abort', stop, { once: true })
        this.#pump(source)
        if (queue.some(p => p.item === item)) {
          // fetch attaches its own timeout and cancellation only at onRequestStart.
          // Hand off to the real controller when an upstream connection opens.
          waiting = {
            get aborted() { return !!cancelled || !!connected?.aborted },
            get reason() { return cancelled ?? connected?.reason ?? null },
            get paused() { return connected?.paused ?? false },
            pause() { connected?.pause() }, resume() { connected?.resume() }, abort: cancel,
          }
          handler.onRequestStart?.(waiting, null)
        }
      }
      return true
    })
  }
}
