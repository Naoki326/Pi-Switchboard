import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { outbound, type RequestOwner } from './outbound.ts'
import { outboundSource } from './outbound-source.ts'
import { Turns } from './turns.ts'

export type Investment = {
  account: string
  reason: string
  urgency: 'interactive' | 'unblock' | 'commitment' | 'background'
  deferUntil?: string
}

export function installInvestments(db: DatabaseSync, burst?: number) {
  db.exec(`CREATE TABLE IF NOT EXISTS investments (
    taskId INTEGER UNIQUE REFERENCES tasks, runId TEXT UNIQUE REFERENCES runs, mailId INTEGER UNIQUE REFERENCES mail,
    data TEXT NOT NULL CHECK(json_valid(data)), exclusive TEXT,
    CHECK((taskId IS NOT NULL)+(runId IS NOT NULL)+(mailId IS NOT NULL)=1)
  ) STRICT`)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('investments') WHERE name='exclusive'").get()) {
    db.exec('ALTER TABLE investments ADD COLUMN exclusive TEXT')
  }
  const sources = new Map<string, Turns>()
  outbound(db).choose = (source, waiting) => {
    const turns = sources.get(source) ?? new Turns(burst)
    sources.set(source, turns)
    return turns.take(waiting.map(({ owner, attemptId }) => {
      const { kind, id } = owner
      const investment = kind === 'mail' || kind === 'run' ? readInvestment(db, kind, id) : undefined
      return { attemptId, ...investment ?? { account: kind, urgency: 'commitment' as const } }
    })).attemptId
  }
}

export function backfillInvestments(db: DatabaseSync) {
  // Filing creates a new task. Resolve older sources before their descendants.
  const plans = db.prepare(`SELECT p.taskId,p.sourceId,p.promotedRun FROM work_plans p
    JOIN tasks s ON s.id=p.sourceId AND s.projectId IS p.projectId
    JOIN tasks t ON t.id=p.taskId AND t.projectId IS p.projectId
    WHERE NOT EXISTS (SELECT 1 FROM investments WHERE taskId=p.taskId)
      AND (p.promotedRun IS NULL OR EXISTS (SELECT 1 FROM runs WHERE id=p.promotedRun AND taskId=p.sourceId))
    ORDER BY p.taskId`)
  for (const row of plans.all()) {
    investTask(db, Number(row.taskId), { sourceId: Number(row.sourceId),
      investment: row.promotedRun ? readInvestment(db, 'run', String(row.promotedRun)) : undefined })
  }

  const ready = db.prepare(`SELECT r.id,r.taskId,r.parentRunId,coalesce(r.retryOf,r.resumedFrom,b.runId) AS resume
    FROM continuations c JOIN runs r ON r.id=c.runId AND r.taskId=c.scope
    LEFT JOIN board b ON b.id=r.replyTo AND b.taskId=r.taskId AND b.kind='question'
    WHERE c.state='ready' AND r.status='running' AND NOT EXISTS (SELECT 1 FROM investments WHERE runId=r.id)`)
  for (const row of ready.all()) {
    investRun(db, String(row.id), Number(row.taskId), {
      resume: row.resume ? String(row.resume) : undefined,
      branch: row.parentRunId ? String(row.parentRunId) : undefined,
    })
  }

  const letters = db.prepare(`SELECT m.id,m.replyTo,m.runId,m.taskId,m.fromId FROM mail m
    WHERE NOT EXISTS (SELECT 1 FROM investments WHERE mailId=m.id)
      AND ((m.runId IS NULL AND m.taskId IS NULL AND m.fromId IS NULL)
        OR EXISTS (SELECT 1 FROM runs r WHERE r.id=m.runId AND r.taskId=m.taskId))
      AND (m.replyTo IS NULL OR EXISTS (SELECT 1 FROM mail p WHERE p.id=m.replyTo AND p.id<m.id
        AND p.agentId=m.agentId AND p.runId IS m.runId AND p.taskId IS m.taskId AND p.fromId IS m.fromId))
    ORDER BY m.id`)
  for (const row of letters.all()) {
    investMail(db, Number(row.id), row.replyTo as number | null, row.runId ? {
      runId: String(row.runId), taskId: Number(row.taskId), from: row.fromId,
    } : undefined)
  }
}

// Resolve a single scheduling pass against one offline snapshot. Independent
// runtime startup times must not decide which ready investment gets the slot.
const lookups = new WeakMap<DatabaseSync, { reads: ((models: ModelRuntime) => void)[]; done: Promise<void> }>()

function lookup(db: DatabaseSync, read: (models: ModelRuntime) => void) {
  let batch = lookups.get(db)
  if (!batch) {
    const reads: ((models: ModelRuntime) => void)[] = []
    const done = Promise.resolve().then(async () => {
      lookups.delete(db)
      const models = await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false })
      try { for (const read of reads) read(models) }
      finally { await models.dispose() }
    })
    batch = { reads, done }
    lookups.set(db, batch)
  }
  batch.reads.push(read)
  return batch.done
}

export function sourceGate(db: DatabaseSync, target: { provider: string; model: string }, signal: AbortSignal, owner: RequestOwner) {
  const ledger = outbound(db)
  let source: string | null | undefined
  function resolve(models: ModelRuntime) {
    if (signal.aborted) return
    const base = models.getModel(target.provider, target.model)?.baseUrl
    source = base && URL.canParse(base) ? outboundSource(base) : null
  }
  function check() {
    if (source === null) return
    if (source === undefined) return lookup(db, resolve)
    const row = db.prepare('SELECT max(retryAt) AS until FROM outbound_attempts WHERE source=? AND retryAt IS NOT NULL').get(source)!
    const wait = Number(row.until) - Date.now()
    if (wait > 0) return delay(Math.min(wait, 2_147_483_647), undefined, { signal })
    return ledger.admit(source, owner, signal)
  }
  return Object.assign(check, {
    reserve: () => { if (source) ledger.reserve(source, owner) },
    yield: () => ledger.yieldAdmission(owner),
    close: () => ledger.cancelAdmission(owner),
  })
}

export function modelQueued(db: DatabaseSync, kind: 'mail' | 'run', id: string | number) {
  return !!db.prepare("SELECT 1 FROM outbound_attempts WHERE kind=? AND owner=? AND state='waiting' LIMIT 1").get(kind, String(id))
}

export function readInvestment(db: DatabaseSync, kind: 'task' | 'run' | 'mail', id: string | number): Investment | undefined {
  const row = db.prepare(`SELECT data FROM investments WHERE ${kind}Id=?`).get(id)
  return row && JSON.parse(String(row.data))
}

export function exclusiveKeys(input?: string[]): string[] | undefined {
  if (input === undefined) return
  if (!Array.isArray(input) || input.length > 16 || input.some(k => typeof k !== 'string' || !k.trim() || k.length > 160)) {
    throw Error('请提供本次实际占用的设备或独占工程标识')
  }
  return [...new Set(input.map(key => key.trim()))].sort()
}

export function readExclusive(db: DatabaseSync, kind: 'task' | 'run', id: string | number): string[] | undefined {
  const row = db.prepare(`SELECT exclusive FROM investments WHERE ${kind}Id=?`).get(id)
  return row?.exclusive ? JSON.parse(String(row.exclusive)) : undefined
}

function validate(input: Investment) {
  if (!input || typeof input.account !== 'string' || !input.account.trim() || input.account.length > 160 ||
      typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 1000 ||
      !['unblock', 'commitment', 'background'].includes(input.urgency) ||
      (input.deferUntil !== undefined && (typeof input.deferUntil !== 'string' || !Number.isFinite(Date.parse(input.deferUntil)))) ||
      Object.keys(input).some(k => !['account', 'reason', 'urgency', 'deferUntil'].includes(k))) throw Error('请核对投入归属、理由、紧迫性和可推迟时机')
  return { ...input, account: input.account.trim() }
}

type Arrangement = {
  exclusive?: string[]
  timing?: Omit<Investment, 'account'>
}

function scheduled(base: Investment, timing?: Arrangement['timing']) {
  return timing ? validate({ ...timing, account: base.account }) : base
}

export function investTask(db: DatabaseSync, id: number, plan: Arrangement & { investment?: Investment; sourceId?: number } = {}) {
  const task = db.prepare('SELECT projectId,priority,parentTaskId FROM tasks WHERE id=?').get(id)!
  const parent = plan.sourceId ?? Number(task.parentTaskId)
  const base: Investment = plan.investment !== undefined ? validate(plan.investment) : parent ? taskInvestment(db, parent) : {
    account: task.projectId ? `project:${task.projectId}` : `task:${id}`,
    reason: `工作 #${id} · ${task.priority}优先级`,
    urgency: task.priority === '高' ? 'unblock' : task.priority === '低' ? 'background' : 'commitment',
  }
  const investment = scheduled(base, plan.timing)
  db.prepare('INSERT INTO investments(taskId,data,exclusive) VALUES (?,?,?)')
    .run(id, JSON.stringify(investment), JSON.stringify(exclusiveKeys(plan.exclusive)) ?? null)
  return investment
}

function taskInvestment(db: DatabaseSync, id: number): Investment {
  return readInvestment(db, 'task', id) ?? investTask(db, id)
}

export function investRun(db: DatabaseSync, id: string, taskId: number,
  plan: Arrangement & { resume?: string; branch?: string } = {}) {
  const origin = plan.resume ?? plan.branch
  const base = (origin && readInvestment(db, 'run', origin)) || taskInvestment(db, taskId)
  // A new branch shares the investment, not necessarily the editor or device.
  const exclusive = plan.resume ? readExclusive(db, 'run', plan.resume) :
    exclusiveKeys(plan.exclusive) ?? (plan.branch ? undefined : readExclusive(db, 'task', taskId))
  db.prepare('INSERT INTO investments(runId,data,exclusive) VALUES (?,?,?)')
    .run(id, JSON.stringify(scheduled(base, plan.timing)), JSON.stringify(exclusive) ?? null)
}

export function investMail(db: DatabaseSync, id: number, replyTo: number | null, source?: { runId: string; taskId: number; from?: unknown }) {
  const prior = replyTo && readInvestment(db, 'mail', replyTo)
  const work = source && (readInvestment(db, 'run', source.runId) ?? taskInvestment(db, source.taskId))
  const investment: Investment = prior || (source?.from ? work : undefined) || {
    account: work?.account ?? `topic:${replyTo ?? id}`, reason: '等待答复', urgency: 'interactive',
  }
  db.prepare('INSERT INTO investments(mailId,data) VALUES (?,?)').run(id, JSON.stringify(investment))
}
