import { createHash } from 'node:crypto'
import type { OwnerView } from './owner-view.ts'

export type EvidenceQuery = {
  category: 'runs' | 'receipts' | 'changes' | 'deliveries' | 'waiting'
  kind?: string
  status?: string
  cursor?: string
}

// Native revisions are not part of the receipt import schema. Only expose identifiers.
function revision(value: string | null) {
  return value && /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,127}$/u.test(value) ? value : null
}

// OwnerView hashes the ordered arrays, including tie breakers. An offset is
// meaningful only in that exact version and with the same filters.
function select(view: OwnerView, { category, kind, status }: EvidenceQuery, offset: number) {
  function matches(rowKind: string, rowStatus: string) {
    return (kind === undefined || kind === rowKind) && (status === undefined || status === rowStatus)
  }
  function page<T, R>(items: T[], project: (item: T) => R) {
    return { total: items.length, rows: items.slice(offset, offset + 20).map(project) }
  }
  switch (category) {
    case 'receipts':
    case 'changes': {
      const items = category === 'receipts' ? view.receipts.current : view.receipts.changes
      return page(items.filter(e => matches(e.kind, e.status)), e => ({
        taskId: e.taskId, ref: e.ref, source: e.source, eventId: e.eventId, objectId: e.objectId,
        revision: e.revision, kind: e.kind, status: e.status, at: e.at, withdrawn: e.withdrawn,
        exception: e.exception, capacity: e.capacity, start: e.start, position: e.position,
        batch: e.batch, successfulAttempts: e.successfulAttempts, runId: e.runId, actorId: e.actorId,
      }))
    }
    case 'runs':
      return page(view.facts.runs.filter(r => matches(r.mode, r.status)), r => ({
        taskId: r.taskId, ref: `run:${r.runId}`, kind: r.mode, status: r.status, cycle: r.cycle,
        agentId: r.agentId, at: r.status === 'running' ? r.startedAt : r.endedAt,
        delegatedByAgentId: r.delegatedByAgentId, origin: r.origin, handback: r.handback,
      }))
    case 'deliveries':
      return page(view.native.deliveries.filter(d => matches('delivery', d.status)), d => ({
        taskId: d.taskId, ref: d.ref, kind: 'delivery', status: d.status, cycle: d.cycle,
        currentCycle: d.currentCycle, hasEvidence: d.hasEvidence, agentId: d.agentId, revision: revision(d.revision), at: d.at,
        adoptedByParent: d.taskId === view.facts.taskId ? undefined :
          view.native.adoptions.some(a => a.childTaskId === d.taskId && a.runId === d.runId),
      }))
    case 'waiting':
      return page(view.native.waiting.filter(w => matches(w.ref.split(':', 1)[0], 'waiting')), w => ({
        taskId: w.taskId, ref: w.ref, kind: w.ref.split(':', 1)[0], status: 'waiting',
      }))
    default: throw Error('无效的证据分类')
  }
}

export function evidencePage(view: OwnerView, branch: string, query: EvidenceQuery) {
  const { taskId, ownerAgentId, transferId, cycle } = view.facts
  const { category, kind, status, cursor } = query
  const { version, window: { from } } = view
  const scope = JSON.stringify([ownerAgentId, taskId, transferId, cycle, view.facts.workRevision, branch, version, from, category, kind, status])
  const token = (index: number) => `${index}.${createHash('sha256').update(scope).update(String(index)).digest('base64url')}`
  const offset = cursor === undefined ? 0 : typeof cursor === 'string' ? Number(cursor.split('.', 1)[0]) : NaN
  if (!Number.isSafeInteger(offset) || offset < 0 || (cursor !== undefined && cursor !== token(offset))) {
    throw Object.assign(Error('证据读取范围或版本已变化，请重新取数'), { status: 409 })
  }

  const { total, rows } = select(view, query, offset)
  if (offset > 0 && offset >= total) throw Error('无效的证据页位置')
  const coverage = category === 'receipts' || category === 'changes' ? view.receipts.coverage : undefined
  const readId = token(0)
  for (;;) {
    const end = offset + rows.length
    const result = { taskId, version, from, category, readId, coverage, total, rows, next: end < total ? token(end) : undefined }
    if (Buffer.byteLength(JSON.stringify(result)) <= 4096) return result
    if (rows.length <= 1) throw Error('单条证据超出字节限制，无法完整列出')
    rows.pop()
  }
}
