import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { workRecords } from './owner-records.ts'
import { ownerFacts } from './owner-facts.ts'
import { ownerOutcomes } from './owner-outcomes.ts'
import { readOutcomes, type OutcomeReceipt, type OutcomeWatermark } from './outcome-receipts.ts'

export type OwnerView = ReturnType<typeof ownerView>
export type OwnerWindow = { asOf: number; from: number; zone: string }

export function ownerWindow(question: string, asOf = Date.now()): OwnerWindow {
  const today = new Date(asOf)
  today.setHours(0, 0, 0, 0)
  const [, amount, unit] = question.match(/(?:近|过去|最近|这)?\s*(\d{1,3}|[一二两三四五六七八九十])\s*(小时|天)/) ?? []
  const n = Number(amount) || '零一二三四五六七八九十'.indexOf(amount === '两' ? '二' : amount)
  const hours = n > 0 ? n * (unit === '小时' ? 1 : 24) : /近一周|过去一周/.test(question) ? 168 : 72
  return { asOf, from: /今天|今日/.test(question) ? today.getTime() : asOf - hours * 3600000,
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone }
}

function summarize(source: string, kind: string, revision: string, events: OutcomeReceipt[]) {
  const results = events.filter(e => e.capacity === undefined && e.start === undefined)
  const capacities = new Set(events.flatMap(e => e.capacity === undefined ? [] : [e.capacity]))
  const starts = new Set(events.flatMap(e => e.start === undefined ? [] : [e.start]))
  const positions = results.flatMap(e => e.position === undefined || e.exception ? [] : [e.position]).sort((a,b) => a-b)
  const [start] = starts
  const contiguous = starts.size === 1 && positions.length && positions.every((pos,i) => pos === start + i)
  const groups = Map.groupBy(results, e => e.status)
  const [capacity] = capacities
  const last = results.findLast(e => !e.exception)
  return { source, kind, revision, last,
    capacity: capacities.size === 1 && capacity >= results.length ? capacity : undefined,
    through: contiguous ? positions.at(-1) : undefined,
    incompleteChain: !!positions.length && !contiguous,
    conflict: capacities.size > 1 || capacity < results.length || starts.size > 1,
    statuses: [...groups].map(([status, items]) => ({ status, count: items.length, exceptions: items.filter(e => e.exception) })) }
}

function business(db: DatabaseSync, taskId: number, { asOf, from }: OwnerWindow) {
  const task = db.prepare(`SELECT p.id FROM tasks c JOIN tasks p ON p.id=c.parentTaskId
    WHERE c.id=? AND c.projectId IS p.projectId`).get(taskId)
  const { events, batches } = readOutcomes(db, Number(task?.id ?? taskId), asOf)
  const visible = (e: OutcomeReceipt) => !task || e.taskId === taskId
  const heads = new Map<string, OutcomeWatermark>()
  for (const batch of batches) if ((heads.get(batch.source)?.watermark ?? -1) < batch.watermark) heads.set(batch.source, batch)
  const latest = new Map<string, OutcomeReceipt>()
  const conflicts = new Set<string>()
  // Fold across the family before narrowing to a child. Moving an object must retire its previous placement.
  for (const event of events) {
    const key = JSON.stringify([event.source, event.kind, event.objectId])
    const prior = latest.get(key)
    if (!prior || prior.sequence < event.sequence) {
      latest.set(key, event)
      conflicts.delete(key)
    } else if (prior.sequence === event.sequence) conflicts.add(key)
  }
  const disputed = [...conflicts].filter(key => visible(latest.get(key)!)).length
  const current = events.filter(e => {
    const key = JSON.stringify([e.source, e.kind, e.objectId])
    return visible(e) && latest.get(key) === e && !e.withdrawn && !conflicts.has(key)
  })
  const buckets = Map.groupBy(current, e => JSON.stringify([e.source, e.kind, e.revision]))
  const groups = [...buckets.values()].map(items => summarize(items[0].source, items[0].kind, items[0].revision, items))
  const coverage: 'missing' | 'partial' | 'complete' | 'conflict' = !heads.size ? 'missing' : disputed || groups.some(g => g.conflict) ? 'conflict'
    : [...heads.values()].every(h => h.coverage === 'complete') ? 'complete' : 'partial'
  const changes = events.filter(e => visible(e) && from <= e.at && e.at < asOf)
  return { coverage, heads: [...heads.values()], disputed, groups, current, changes }
}

// Hash the same JSON bytes in property order without holding one large UTF-16 string.
function viewVersion(facts: ReturnType<typeof ownerFacts>, native: ReturnType<typeof ownerOutcomes>, receipts: ReturnType<typeof business>) {
  const hash = createHash('sha256')
  const chunk = 128
  function write(value: unknown) {
    if (!Array.isArray(value) || value.length <= chunk) {
      hash.update(JSON.stringify(value))
      return
    }
    hash.update('[')
    for (let i = 0; i < value.length; i += chunk) {
      if (i) hash.update(',')
      hash.update(JSON.stringify(value.slice(i, i + chunk)).slice(1, -1))
    }
    hash.update(']')
  }
  hash.update('[')
  for (const record of [facts, native]) {
    hash.update('{')
    let separator = ''
    for (const [key, value] of Object.entries(record)) {
      if (value === undefined) continue
      hash.update(separator + JSON.stringify(key) + ':')
      write(value)
      separator = ','
    }
    hash.update('},')
  }
  write(receipts.heads)
  hash.update(',')
  write(receipts.current)
  hash.update(',')
  write(receipts.changes)
  return hash.update(']').digest('hex')
}

export function ownerView(db: DatabaseSync, taskId: number, options: Partial<Pick<OwnerWindow, 'from' | 'asOf'>> = {}) {
  const window = { ...ownerWindow('', options.asOf), ...options }
  const standalone = !db.isTransaction
  if (standalone) db.exec('BEGIN')
  try {
    const facts = ownerFacts(db, taskId, window.asOf)
    const outcomes = ownerOutcomes(db, facts, window.asOf)
    const native = { ...outcomes, records: workRecords(db, facts, outcomes.deliveries, new Date(window.asOf).toISOString()) }
    const receipts = business(db, taskId, window)
    const period = { succeeded: 0, failed: 0, interrupted: 0, stopped: 0, running: 0, selfSuccess: 0, undated: 0 }
    const start = new Date(window.from).toISOString(), end = new Date(window.asOf).toISOString()
    for (const run of facts.runs) {
      const time = run.status === 'running' ? run.startedAt : run.endedAt
      if (!time) period.undated++
      else if (start <= time && time < end) {
        period[run.status]++
        if (run.status === 'succeeded' && run.agentId !== null && run.agentId === facts.ownerAgentId) period.selfSuccess++
      }
    }
    const version = viewVersion(facts, native, receipts)
    return { facts, native, receipts, period, window, version }
  } finally {
    if (standalone) db.exec('ROLLBACK')
  }
}
