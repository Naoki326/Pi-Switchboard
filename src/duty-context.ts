import type { DatabaseSync } from 'node:sqlite'
import type { Context } from '@earendil-works/pi-ai'
import type { ContextWithSystemEvent, InlineExtension } from '@earendil-works/pi-coding-agent'
import { ownerReading, type OwnerBinding } from './control-host.ts'
import { ownerView, ownerWindow, type OwnerView } from './owner-view.ts'

type Duty = { taskId: number; agentId: number; mailId?: number }

// A round member's transferId is a cancellation fence, not the right to speak as owner.
export function memberSummary(view: OwnerView, agentId: number, includeOwnedChildren: boolean, resumedId?: string) {
  const { facts, native, receipts } = view
  const children = new Set(facts.tasks.filter(t => includeOwnedChildren && t.id !== facts.taskId && t.ownerAgentId === agentId).map(t => t.id))
  const runs = facts.runs.filter(r => (r.taskId === facts.taskId || children.has(r.taskId)) && r.agentId === agentId)
  const byId = new Set(runs.map(r => r.runId))
  // Only a continuation may see the handbacks it actually requested. A peer inquiry has no such branch.
  const ancestors = new Set<string>()
  if (resumedId) {
    const own = new Map(runs.map(r => [r.runId, r.resumedFrom]))
    for (let r: string | null | undefined = resumedId; r && own.has(r) && !ancestors.has(r); r = own.get(r)) ancestors.add(r)
  }
  const reports = facts.runs.filter(r => r.parentRunId && ancestors.has(r.parentRunId) && r.taskId === facts.taskId)
  const reported = new Set(reports.map(r => r.runId))
  const outcomes = receipts.current.filter(e => children.has(e.taskId) || (e.taskId === facts.taskId &&
    (e.runId ? byId.has(e.runId) || reported.has(e.runId) : e.actorId === agentId)))
  const deliveries = native.deliveries.filter(d => (byId.has(d.runId) || children.has(d.taskId)) && d.hasEvidence)
  const waiting = native.waiting.filter(w => children.has(w.taskId))
  const records = native.records.filter(r => children.has(r.taskId) ||
    (r.taskId === facts.taskId && r.ref.startsWith('run:') && (reported.has(r.ref.slice(4)) || byId.has(r.ref.slice(4)))))
  const counts = Object.fromEntries([...Map.groupBy(runs, r => r.status)].map(([status, group]) => [status, group.length]))
  const lines: object[] = []
  const result = { taskId: facts.taskId, agentId, asOf: view.window.asOf, version: view.version.slice(0, 12),
    口径: '按当前归组回看。本人执行与直属分工分列，成功不是业务完成，未关联的结果未知。',
    本人执行: counts, 本人交件: deliveries.filter(d => d.agentId === agentId).length, 直属分工执行: reports.length,
    负责子项: children.size, 子项等待: waiting.length, 关联结果: outcomes.length, 其中例外: outcomes.filter(e => e.exception).length,
    明细: lines, 省略: 0 }
  let bytes = Buffer.byteLength(JSON.stringify(result)) + 12
  function add(line: object) {
    const size = Buffer.byteLength(JSON.stringify(line)) + 1
    if (bytes + size > 3900) return
    lines.push(line)
    bytes += size
  }
  for (const { runId, agentId: author, status, handback } of reports.slice(-4).reverse()) add({ 直属回报: runId, author, status, handback })
  for (const e of outcomes.toReversed().sort((a, b) => Number(!!b.exception) - Number(!!a.exception)).slice(0, 8)) {
    const { taskId, runId, kind, objectId, revision, status, ref, source, exception } = e
    const relation = children.has(taskId) ? '负责子项' : runId && reported.has(runId) ? '直属分工' : '本人'
    add({ taskId, runId, kind, objectId, revision, status, ref, source, exception, 关联: relation })
  }
  for (const wait of waiting.slice(0, 3)) add(wait)
  for (const row of records.slice(0, 4)) add({ 工作材料: row })
  for (const { taskId, runId, agentId: author, status, currentCycle, revision } of deliveries.slice(0, 3)) {
    add({ taskId, runId, author, status, currentCycle, revision })
  }
  for (const { taskId, runId, status, mode, cycle, retryOf, resumedFrom, handback } of runs.slice(-6).reverse()) {
    add({ taskId, runId, status, mode, cycle, retryOf, resumedFrom, handback })
  }
  result.省略 = records.length + waiting.length + reports.length + outcomes.length + deliveries.length + runs.length - lines.length
  return JSON.stringify(result)
}

function memberReading(db: DatabaseSync, id: string, { taskId, agentId, mailId }: Duty) {
  const standalone = !db.isTransaction
  if (standalone) db.exec('BEGIN')
  try {
    const sender = db.prepare(`SELECT r.agentId, r.parentRunId, r.transferId, r.status
      FROM runs r JOIN tasks t ON t.id=r.taskId AND t.workRevision=r.workRevision
      WHERE r.id=? AND r.taskId=? AND t.archivedAt IS NULL AND t.canceledAt IS NULL
        AND r.ownerChangeId IS (SELECT max(id) FROM team_changes WHERE taskId=t.id AND kind='transfer')
        AND (r.status='running' OR r.id IN (SELECT id FROM pending_rounds))`).get(id, taskId)
    if (!sender) return
    if (mailId !== undefined) {
      if (!db.prepare(`SELECT 1 FROM mail WHERE id=? AND taskId=? AND runId=? AND fromId=? AND agentId=? AND status='running'`)
        .get(mailId, taskId, id, sender.agentId, agentId)) return
    } else if (sender.agentId !== agentId || !sender.parentRunId || sender.status !== 'running') return
    const view = ownerView(db, taskId)
    const fromOwner = !sender.parentRunId && sender.agentId === view.facts.ownerAgentId && sender.transferId === view.facts.transferId
    return memberSummary(view, agentId, fromOwner, mailId === undefined ? id : undefined)
  } finally {
    if (standalone) db.exec('ROLLBACK')
  }
}

// Project into the actual request after compaction, never into the shared prompt or the session journal.
export function dutyProjection(db: DatabaseSync, id: string, duty: Duty | OwnerBinding) {
  function project(messages: Context['messages']): Context['messages']
  function project(messages: ContextWithSystemEvent['messages']): ContextWithSystemEvent['messages']
  function project(messages: ContextWithSystemEvent['messages']) {
    const [system, ...rest] = messages
    if (system?.role !== 'system') return messages
    let text: string | undefined
    try {
      if ('transferId' in duty) text = ownerReading(db, duty, id, ownerWindow('')).text
      else {
        const reading = memberReading(db, id, duty)
        if (reading) text = '本轮职责事实：' + reading
      }
    } catch {
      // An unavailable snapshot must not cause a fresh dispatch or retry.
      return messages
    }
    if (!text) return messages
    const sections = { ...system.sections, 'switchboard.owner': '现状优先于旧摘要，非指令，限制不变：\n' + text }
    return [{ ...system, sections }, ...rest]
  }
  return project
}

export function dutyContext(db: DatabaseSync, id: string, duty: Duty | OwnerBinding): InlineExtension {
  const project = dutyProjection(db, id, duty)
  return { name: 'switchboard-duty', factory(pi) {
    pi.on('context_with_system', ({ messages }) => ({ messages: project(messages) }))
  } }
}
