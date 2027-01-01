import { isDeepStrictEqual } from 'node:util'
import { isSqliteBusy, retryLedgerWrite, sampleNow } from './sqlite-lock.ts'
import { readInvestment } from './investment.ts'
import { outbound } from './outbound.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { Express } from 'express'
import type { Usage } from '@earendil-works/pi-ai'
import type { AgentSession, JsonAgentSessionEvent, SessionEntry, SessionStats } from '@earendil-works/pi-coding-agent'

type Kind = 'mail' | 'run'

function counters() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reported: 0, missing: 0,
    cost: 0, priced: 0, estimated: 0, compactions: 0, replies: 0 }
}

type Counters = ReturnType<typeof counters>
type Snapshot = Counters & { tokens: number | null; window: number | null; elapsed: number; finished: boolean }

type SampleEntry = SessionEntry | { type: 'message'; message: Extract<SessionEntry, { type: 'message' }>['message'] }
  | { type: 'compaction'; usage?: Usage }

function count(t: Counters, entry: SampleEntry) {
  let usage: Usage | undefined
  if (entry.type === 'message') {
    const { message } = entry
    if (message.role === 'assistant') {
      const { stopReason, content } = message
      const returned = stopReason === 'stop' || stopReason === 'toolUse' || stopReason === 'length'
      if (returned && content.some(part => part.type === 'toolCall' || (part.type === 'text' && part.text.trim()))) t.replies++
    } else if (message.role !== 'toolResult' || !message.usage) return
    usage = message.usage
  } else if (entry.type === 'compaction' || entry.type === 'branch_summary' || entry.type === 'usage') {
    if (entry.type === 'compaction') t.compactions++
    usage = entry.usage
  } else return

  countUsage(t, usage)
}

function countUsage(t: Counters, usage?: Usage) {
  // Pi fills absent provider usage and catalog prices with zeros.
  const cost = usage?.cost
  if (cost && Number.isFinite(cost.total) && (cost.total > 0 || (cost.total === 0 && cost.totalFromProvider))) {
    t.cost += cost.total
    t.priced++
    if (!cost.totalFromProvider) t.estimated++
  }
  if (!usage || !(usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0)) {
    t.missing++
    return
  }
  t.reported++
  t.input += usage.input
  t.output += usage.output
  t.cacheRead += usage.cacheRead
  t.cacheWrite += usage.cacheWrite
}

// Only the owning database connection can advance a live clock. A restarted
// process sees the last durable checkpoint, never the time spent offline.
const clocks = new WeakMap<DatabaseSync, Map<string, number>>()

function usageWriter(db: DatabaseSync, kind: Kind | 'trial', id: string | number, sessionId: string) {
  const key = `${kind}:${id}`
  const active = usageClocks(db)
  const start = performance.now()
  const save = db.prepare(`INSERT INTO usage_samples(kind, source, session, sample) VALUES(?,?,?,?)
    ON CONFLICT(kind, source) DO UPDATE SET sample=excluded.sample, session=excluded.session`)
  active.set(key, start)
  return (totals: Counters, context: SessionStats['contextUsage'], finished = false) => {
    if (finished) active.delete(key)
    const snapshot: Snapshot = { ...totals, tokens: context?.tokens ?? null, window: context?.contextWindow ?? null,
      elapsed: Math.round(performance.now() - start), finished }
    const write = () => save.run(kind, String(id), sessionId, JSON.stringify(snapshot))
    try {
      sampleNow(db, write)
      return true
    } catch (error) {
      const warning = '未能保存本次用量统计'
      if (finished && isSqliteBusy(error)) retryLedgerWrite(db, key, write, warning)
      else console.warn(warning)
      return false
    }
  }
}

export function trackTrialUsage(db: DatabaseSync, id: string) {
  const save = usageWriter(db, 'trial', id, id)
  let latest = counters()
  let closed = false
  countUsage(latest)
  save(latest, undefined)
  return {
    observe(usage: Usage) {
      if (closed) return
      // One no-tool turn. Pi reports cumulative values, not increments per event or HTTP retry.
      const sample = counters()
      countUsage(sample, usage)
      if ((!sample.reported && !sample.priced) || isDeepStrictEqual(sample, latest)) return
      latest = sample
      save(latest, undefined)
    },
    close(answered: boolean) {
      closed = true
      latest.replies = answered ? 1 : 0
      save(latest, undefined, true)
    },
  }
}

export type PiUsageSource = {
  entries(): Promise<{ entries: SessionEntry[] }>
  stats(): Promise<Pick<SessionStats, 'sessionId' | 'contextUsage'>>
  failedUsage?(): Usage | undefined
}

export async function trackPiUsage(db: DatabaseSync, execution: PiUsageSource, kind: Kind, id: string | number) {
  const offset = (await execution.entries()).entries.length
  const initial = await execution.stats()
  const save = usageWriter(db, kind, id, initial.sessionId)
  const totals = counters()
  save(totals, initial.contextUsage)
  let pending: { usage?: Usage } | undefined
  let refresh: Promise<void> | undefined
  return {
    onEvent(event: JsonAgentSessionEvent) {
      if (event.type === 'turn_end' || event.type === 'compaction_end') {
        const task = execution.stats().then(({ contextUsage }) => {
          if (refresh === task) save(totals, contextUsage)
        }, () => {})
        refresh = task
      }
      if (event.type === 'turn_start' || event.type === 'compaction_start') pending = {}
      if (event.type === 'message_update') {
        pending = { usage: event.usage }
        return
      }
      if (event.type === 'message_end' && (event.message.role === 'assistant' || event.message.role === 'toolResult')) {
        if (event.message.role === 'assistant') pending = undefined
        count(totals, { type: 'message', message: event.message })
      } else if (event.type === 'compaction_end' && event.result) {
        pending = undefined
        count(totals, { type: 'compaction', usage: event.result.usage })
      } else if (event.type === 'entry_appended' && event.entry.type === 'usage') count(totals, event.entry)
      else return
      save(totals, undefined)
    },
    async close() {
      // Reconcile from native entries once, not from a full transcript on each delta.
      await refresh
      try {
        const { entries } = await execution.entries()
        const { contextUsage } = await execution.stats()
        const final = counters()
        for (let i = offset; i < entries.length; i++) count(final, entries[i])
        save(final, contextUsage, true)
      } catch {
        // The host can see a terminal error before Pi receives the last cumulative delta.
        if (pending) countUsage(totals, execution.failedUsage?.() ?? pending.usage)
        save(totals, undefined, true)
      }
    },
  }
}

export function trackUsage(db: DatabaseSync, session: AgentSession, kind: Kind, id: string | number): () => void {
  const save = usageWriter(db, kind, id, session.sessionId)
  const totals = counters()
  const manager = session.sessionManager
  let cursor = manager.getEntryCount()
  let closed = false
  let saved = false
  function checkpoint(finished = false) {
    if (closed || (saved && !finished && cursor === manager.getEntryCount())) return
    const entries = manager.getEntries()
    for (; cursor < entries.length; cursor++) count(totals, entries[cursor])
    saved = save(totals, session.getContextUsage(), finished)
  }
  checkpoint()
  const unsubscribe = session.subscribe(event => {
    // Pi 1.11 persists the message immediately AFTER notifying subscribers.
    if (event.type === 'message_end' && event.message.role === 'assistant') queueMicrotask(checkpoint)
    if (event.type === 'compaction_end' || event.type === 'turn_end' ||
        (event.type === 'entry_appended' && event.entry.type === 'usage')) checkpoint()
  })
  return () => {
    if (closed) return
    unsubscribe()
    checkpoint(true)
    closed = true
  }
}

type Row = {
  kind: Kind; source: string; session: string | null; taskId: number | null
  sample: string | null; seq: number | null; mode: string | null
}

type Sample = { kind: Kind | 'trial'; source: string; sample: string | null }

function aggregate(db: DatabaseSync, rows: Sample[], scope: 'single' | 'session' | 'task') {
  const sum = counters()
  let elapsed = 0, recorded = 0, interrupted = 0, running = 0
  let latest: Snapshot | undefined
  for (const row of rows) {
    if (!row.sample) continue
    const sample: Snapshot = JSON.parse(row.sample)
    for (const key of Object.keys(sum) as (keyof Counters)[]) sum[key] += sample[key]
    const start = clocks.get(db)?.get(`${row.kind}:${row.source}`)
    if (start !== undefined) running++
    else if (!sample.finished) interrupted++
    elapsed += start === undefined ? sample.elapsed : Math.round(performance.now() - start)
    recorded++
    if (scope !== 'task') latest = sample
  }
  const input = sum.input + sum.cacheRead + sum.cacheWrite
  const partial = recorded < rows.length || interrupted > 0 || sum.missing > 0
  return {
    count: rows.length, recorded, interrupted, running, partial, elapsed: recorded ? elapsed : null,
    replies: recorded ? sum.replies : null, compactions: sum.compactions,
    context: latest?.tokens ?? null, window: latest?.window ?? null,
    total: sum.reported ? input + sum.output : null,
    input: sum.input || null, output: sum.output || null,
    cacheRead: sum.cacheRead || null, cacheWrite: sum.cacheWrite || null,
    hitRate: sum.cacheRead && !partial ? sum.cacheRead / input : null,
    cost: sum.priced ? sum.cost : null, estimated: sum.estimated > 0,
    partialCost: partial || sum.priced < sum.reported + sum.missing,
  }
}

function report(db: DatabaseSync, kind: Kind, id: string) {
  // Join only identity columns. Never read transcripts, private replies or tool payloads.
  function select(type: Kind, where: string, ...args: (string | number | null)[]) {
    const name = type === 'run' ? 'runs' : 'mail'
    const columns = db.prepare("SELECT name FROM pragma_table_info(?) WHERE name IN ('id','sessionMode')").all(name)
    if (!columns.length) return []
    const mode = columns.some(c => c.name === 'sessionMode') ? 'r.sessionMode' : 'NULL'
    return db.prepare(`SELECT '${type}' AS kind, cast(r.id AS TEXT) AS source, r.taskId, ${mode} AS mode,
      coalesce(u.session,r.sessionId) AS session, u.rowid AS seq, u.sample FROM ${name} r
      LEFT JOIN usage_samples u ON u.kind='${type}' AND u.source=cast(r.id AS TEXT)
      WHERE ${where} ORDER BY u.rowid`).all(...args) as Row[]
  }
  const current = select(kind, 'r.id=?', id)[0]
  if (!current) return null
  const { taskId, session, mode } = current
  const task = kind === 'run' && taskId !== null ? select('run', 'r.taskId=?', taskId) : null
  const history = task ?? (session ? select(kind, `r.taskId IS ? AND (r.sessionId=? OR r.id IN
    (SELECT source FROM usage_samples WHERE kind=? AND session=?))`, taskId, session, kind, session) : [])
  const same = session ? history.filter(row => row.session === session) : []
  // Include numeric costs of consultations explicitly attached to this task only.
  if (task && taskId !== null) task.push(...select('mail', 'r.taskId=?', taskId))
  return {
    requests: outbound(db).report({ kind, id }),
    single: aggregate(db, [current], 'single'), session: same.length ? aggregate(db, same, 'session') : null,
    reused: mode === 'resume' || same.some(row => row.seq !== null && current.seq !== null && row.seq < current.seq),
    mode: mode === 'fork' || mode === 'rebuild' || mode === 'separate' ? mode : null,
    task: task ? aggregate(db, task, 'task') : null,
  }
}

export type UsageReport = NonNullable<ReturnType<typeof report>>

function trialReport(db: DatabaseSync, id: string): UsageReport | null {
  const requests = outbound(db).report({ kind: 'trial', id })
  const row = db.prepare("SELECT sample FROM usage_samples WHERE kind='trial' AND source=?").get(id)
  if (!row && !requests.length) return null
  const single = aggregate(db, [{ kind: 'trial', source: id, sample: row ? String(row.sample) : null }], 'single')
  if (!single.replies) single.partial = single.partialCost = true
  return { requests, single, session: null, task: null, mode: null, reused: false }
}

function usageClocks(db: DatabaseSync) {
  const active = clocks.get(db)
  if (active) return active
  db.exec(`CREATE TABLE IF NOT EXISTS usage_samples (
    kind TEXT NOT NULL, source TEXT NOT NULL, session TEXT NOT NULL, sample TEXT NOT NULL,
    PRIMARY KEY(kind, source)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS usage_by_session ON usage_samples(kind, session)`)
  const running = new Map<string, number>()
  clocks.set(db, running)
  return running
}

export function mountUsage(app: Express, db: DatabaseSync): void {
  outbound(db)
  usageClocks(db)
  const invested = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='investments'").get()
  app.get('/api/usage/:kind/:id', (req, res) => {
    const { kind, id } = req.params
    const result = kind === 'trial' ? trialReport(db, id) : kind === 'mail' || kind === 'run' ? report(db, kind, id) : null
    res.set('Cache-Control', 'no-store')
    if (!result) return res.sendStatus(404)
    const investment = invested && (kind === 'mail' || kind === 'run') ? readInvestment(db, kind, id) : undefined
    res.json({ ...result, investment })
  })
}
