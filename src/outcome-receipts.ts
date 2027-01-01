import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import express, { type Express } from 'express'
import { Type, type Static } from 'typebox'
import { Compile } from 'typebox/compile'

const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const id = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
const key = Type.String({ maxLength: 128, pattern: '^[\\p{L}\\p{N}_][\\p{L}\\p{N}_.:-]*$' })
const label = Type.String({ maxLength: 48, pattern: '^[\\p{L}\\p{N}_][\\p{L}\\p{N}_-]*$' })
// A slash separates two opaque keys only when one contains a namespace.
const ref = Type.String({ maxLength: 160, pattern: '^(?![A-Za-z]:/)(?=[^/]*$|.*:)[\\p{L}\\p{N}_-]+(?::[\\p{L}\\p{N}_-]+)*(?:/[\\p{L}\\p{N}_-]+(?::[\\p{L}\\p{N}_-]+)*)?$' })
const scope = { source: key, rootId: id, projectId: Type.Union([id, Type.Null()]) }
const registry = Compile(Type.Array(Type.Object({ ...scope,
  secret: Type.String({ minLength: 1, maxLength: 512, pattern: '^[!-~]+$' }),
}, { additionalProperties: false })))
const eventSchema = Type.Object({
  eventId: key, taskId: id, objectId: key, revision: key, kind: label, status: label,
  at: count, ref, sequence: count, runId: Type.Optional(key), actorId: Type.Optional(id),
  exception: Type.Optional(Type.Boolean()), withdrawn: Type.Optional(Type.Boolean()),
  batch: Type.Optional(key), capacity: Type.Optional(count), start: Type.Optional(count),
  position: Type.Optional(count), successfulAttempts: Type.Optional(count), group: Type.Optional(label),
}, { additionalProperties: false })
const batchSchema = Type.Object({
  ...scope, watermark: count, coverage: Type.Union([Type.Literal('partial'), Type.Literal('complete')]),
  events: Type.Array(eventSchema, { maxItems: 400 }),
}, { additionalProperties: false })
const batchCheck = Compile(batchSchema)
export type OutcomeEvent = Static<typeof eventSchema>
export type OutcomeBatch = Static<typeof batchSchema>
export type OutcomeWatermark = Omit<OutcomeBatch, 'events'> & { receivedAt: number }
export type OutcomeReceipt = OutcomeEvent & OutcomeWatermark

export function installOutcomeReceipts(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS outcome_batches(
    id INTEGER PRIMARY KEY, source TEXT NOT NULL, rootId INTEGER NOT NULL REFERENCES tasks,
    projectId INTEGER, watermark INTEGER NOT NULL, coverage TEXT NOT NULL, receivedAt INTEGER NOT NULL,
    digest TEXT NOT NULL, UNIQUE(source,watermark)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS outcome_scope ON outcome_batches(rootId,projectId,receivedAt);
  CREATE TABLE IF NOT EXISTS outcome_receipts(
    source TEXT NOT NULL, eventId TEXT NOT NULL, batchId INTEGER NOT NULL REFERENCES outcome_batches,
    taskId INTEGER NOT NULL REFERENCES tasks, payload TEXT NOT NULL, PRIMARY KEY(source,eventId)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS outcome_batch ON outcome_receipts(batchId,taskId);`)
}

function reject(status: number): never {
  throw Object.assign(Error(status === 409 ? '业务凭据与已有记录冲突' : '业务凭据或来源无效'), { status })
}

function authenticate(dir: string, batch: OutcomeBatch, authorization?: string) {
  let entries: unknown
  try { entries = JSON.parse(readFileSync(join(dir, 'outcome-sources.json'), 'utf8')) }
  catch { reject(403) }
  if (!registry.Check(entries)) reject(403)
  const matches = entries.filter(item => item.source === batch.source)
  if (matches.length !== 1) reject(403)
  const { secret, rootId, projectId } = matches[0]
  const expected = Buffer.from('Bearer ' + secret)
  const actual = Buffer.from(authorization ?? '')
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual) ||
      rootId !== batch.rootId || projectId !== batch.projectId) reject(403)
}

const fields = Object.keys(eventSchema.properties)
function append(db: DatabaseSync, batch: OutcomeBatch) {
  const { source, rootId, projectId, watermark, coverage } = batch
  if (!db.prepare('SELECT 1 FROM tasks WHERE id=? AND parentTaskId IS NULL AND projectId IS ?')
    .get(rootId, projectId)) reject(403)
  const member = db.prepare(`SELECT 1 FROM tasks WHERE id=? AND parentTaskId=? AND projectId IS ?`)
  const run = db.prepare(`SELECT r.agentId FROM runs r LEFT JOIN internal_history h ON h.runId=r.id
    JOIN tasks original ON original.id=r.taskId
    WHERE r.id=? AND (h.runId IS NULL OR h.sourceId=r.taskId)
      AND coalesce(h.target,r.taskId)=? AND original.projectId IS ?`)
  const tasks = new Set([rootId])
  const payloads = new Map<string, { taskId: number, payload: string }>()
  for (const event of batch.events) {
    if (!tasks.has(event.taskId)) {
      if (!member.get(event.taskId, rootId, projectId)) reject(403)
      tasks.add(event.taskId)
    }
    if (event.runId !== undefined) {
      const match = run.get(event.runId, event.taskId, projectId)
      if (!match || (event.actorId !== undefined && event.actorId !== match.agentId)) reject(403)
    }
    const payload = JSON.stringify(event, fields)
    const prior = payloads.get(event.eventId)
    if (prior && prior.payload !== payload) reject(409)
    payloads.set(event.eventId, { taskId: event.taskId, payload })
  }
  // Retry identity ignores wire ordering, including repeated identical events.
  const ordered = Array.from(payloads.values(), item => item.payload).sort()
  const digest = createHash('sha256').update(JSON.stringify([rootId, projectId, coverage, ordered])).digest('hex')
  const previous = db.prepare('SELECT digest,receivedAt FROM outcome_batches WHERE source=? AND watermark=?').get(source, watermark)
  if (previous) {
    if (previous.digest !== digest) reject(409)
    return { inserted: 0, receivedAt: previous.receivedAt }
  }
  const receivedAt = Date.now()
  const { lastInsertRowid } = db.prepare(`INSERT INTO outcome_batches(source,rootId,projectId,watermark,coverage,receivedAt,digest)
    VALUES(?,?,?,?,?,?,?)`).run(source, rootId, projectId, watermark, coverage, receivedAt, digest)
  const existing = db.prepare(`SELECT r.payload,b.rootId,b.projectId FROM outcome_receipts r
    JOIN outcome_batches b ON b.id=r.batchId WHERE r.source=? AND r.eventId=?`)
  const insert = db.prepare('INSERT INTO outcome_receipts(source,eventId,batchId,taskId,payload) VALUES(?,?,?,?,?)')
  let inserted = 0
  for (const [eventId, { taskId, payload }] of payloads) {
    const prior = existing.get(source, eventId)
    if (prior) {
      if (prior.payload !== payload || prior.rootId !== rootId || prior.projectId !== projectId) reject(409)
      continue
    }
    insert.run(source, eventId, lastInsertRowid, taskId, payload)
    inserted++
  }
  return { inserted, receivedAt }
}

export function mountOutcomeReceipts(app: Express, db: DatabaseSync, dir: string, transaction: <T>(write: () => T) => T) {
  installOutcomeReceipts(db)
  app.post('/api/outcome-receipts', express.json({ limit: '1mb', inflate: false }), (req, res) => {
    if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.forwarded || req.headers['x-forwarded-for']) reject(403)
    const batch: unknown = req.body
    if (!batchCheck.Check(batch)) reject(400)
    authenticate(dir, batch, req.headers.authorization)
    res.json(transaction(() => append(db, batch)))
  })
}

// One statement fixes both the scope and the receipt snapshot, including empty batches.
export function readOutcomes(db: DatabaseSync, rootId: number, asOf: number) {
  const batches: OutcomeWatermark[] = []
  const events: OutcomeReceipt[] = []
  const rows = db.prepare(`SELECT b.id,b.source,b.rootId,b.projectId,b.watermark,b.coverage,b.receivedAt,r.payload
    FROM tasks q JOIN tasks root ON root.id=coalesce(q.parentTaskId,q.id) AND root.parentTaskId IS NULL
    JOIN outcome_batches b ON b.rootId=root.id AND b.projectId IS root.projectId
    LEFT JOIN outcome_receipts r ON r.batchId=b.id AND (q.id=root.id OR r.taskId=q.id)
      AND EXISTS (SELECT 1 FROM tasks t WHERE t.id=r.taskId AND t.projectId IS root.projectId
        AND (t.id=root.id OR t.parentTaskId=root.id))
    WHERE q.id=? AND q.projectId IS root.projectId AND b.receivedAt<=?
    ORDER BY b.source,b.watermark,b.id`).iterate(rootId, asOf)
  let lastId
  for (const { id, payload, ...metadata } of rows) {
    if (id !== lastId) batches.push(metadata as OutcomeWatermark)
    lastId = id
    if (typeof payload === 'string') {
      const event: OutcomeEvent = JSON.parse(payload)
      if (event.at <= asOf) events.push({ ...event, ...batches.at(-1)! })
    }
  }
  events.sort((a, b) => a.at - b.at || a.sequence - b.sequence || a.source.localeCompare(b.source) || a.eventId.localeCompare(b.eventId))
  return { events, batches }
}
