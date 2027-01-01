import type { DatabaseSync } from 'node:sqlite'
import { snapshot } from './artifacts/store.ts'
import type { OwnerFacts } from './owner-facts.ts'
import type { OwnerDelivery } from './owner-outcomes.ts'

export type RecordQuery = { taskId?: number; kind?: 'board' | 'reports'; offset?: number; agentId?: number }
type Entry = { taskId: number; ref: string; at: string; author: string; agentId: number | null; text: string; revision?: string; kind: string }

function excerpt(value: string, limit: number) {
  const text = value.replace(/(?:"?(?:password|token|secret|api[_-]?key|authorization)"?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|[^,\n}]+)/gi, '[已隐去]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '…').replace(/\s+/g, ' ').trim()
  return text.length > limit ? text.slice(0, limit).toWellFormed() + '…' : text
}

// Only use the shared board and returns in this scope. A historical run link is not access to its former task.
export function workRecords(db: DatabaseSync, facts: OwnerFacts, deliveries: OwnerDelivery[], at: string, query?: RecordQuery) {
  const scope = facts.tasks.filter(t => query?.taskId === undefined || query.taskId === facts.taskId || t.id === query.taskId)
  if (!scope.length) throw Error('只能核对当前范围内的工作')
  const tasks = new Map(scope.map(t => [t.id, t]))
  const offset = query?.offset ?? 0
  const records: Entry[] = []
  const overview = query !== undefined && !query.kind
  if (query?.kind !== 'reports') {
    const rows = db.prepare(`WITH notes AS (
      SELECT id, taskId, createdAt, author, agentId, kind, row_number() OVER (PARTITION BY taskId ORDER BY createdAt DESC,id DESC) AS pos,
        row_number() OVER (PARTITION BY taskId ORDER BY createdAt,id) AS first
      FROM board WHERE taskId IN (SELECT value FROM json_each(?)) AND createdAt<=? AND (kind IN ('note','decision') OR (? AND kind='question'))
        AND (? IS NULL OR agentId=?)
    ) SELECT n.taskId,'board:'||n.id ref,n.createdAt AS at,n.author,n.agentId,n.kind,
        substr(b.text,1,800) || CASE WHEN n.kind='question' AND b.answeredAt<=?
          THEN ' 回复：'||coalesce(substr(b.answer,1,400),'') ELSE '' END AS text
      FROM notes n JOIN board b ON b.id=n.id WHERE (? OR n.pos=1 OR (n.taskId=? AND n.first=1))
      ORDER BY CASE WHEN ? THEN n.pos END,n.createdAt DESC,n.id DESC LIMIT 16 OFFSET ?`)
      .all(JSON.stringify([...tasks.keys()]), at, query ? 1 : 0, query?.agentId ?? null, query?.agentId ?? null,
        at, query ? 1 : 0, facts.taskId, overview ? 1 : 0, offset) as unknown as Entry[]
    for (const row of rows) records.push({ ...row, author: excerpt(row.author, 60), text: excerpt(row.text, !query ? 150 : overview ? 200 : 480) })
  }
  if (query?.kind !== 'board') {
    const delivered = new Map(deliveries.filter(d => d.currentCycle && d.status !== 'rejected').map(d => [d.runId, d]))
    const runs = facts.runs.filter(r => r.status === 'succeeded' && r.endedAt && tasks.get(r.taskId)?.workRevision === r.workRevision &&
      (query?.agentId === undefined || r.agentId === query.agentId) &&
      (r.mode === 'internal' || (query && delivered.has(r.runId)) || (r.parentRunId && r.mode === 'direct' && r.handback)))
      .sort((a,b) => b.endedAt!.localeCompare(a.endedAt!))
    const latest = query?.kind === 'reports' ? runs : [...Map.groupBy(runs, r => r.agentId).values()].map(group => group[0])
    const report = db.prepare('SELECT substr(output,1,1200) AS text FROM runs WHERE id=? AND taskId=? AND workRevision=?')
    for (const r of latest.slice(offset, offset + 8)) {
      const value = report.get(r.runId, r.taskId, r.workRevision)?.text
      let text = typeof value === 'string' ? value : ''
      if (query) {
        const artifact = snapshot(db, r.runId)
        if (artifact && artifact.taskId === r.taskId && artifact.cycle === r.cycle) {
          const { title, summary, sections } = artifact.draft
          const first = sections[0]?.blocks.find(b => 'text' in b)
          text = [title, summary?.[0]?.text ?? first?.text, text].filter(Boolean).join(' · ')
        }
      }
      const delivery = delivered.get(r.runId)
      if (query || text) records.push({ taskId: r.taskId, agentId: r.agentId, ref: `run:${r.runId}`, at: r.endedAt!, author: excerpt(r.executor, 60),
        kind: delivery?.status ?? r.mode, revision: delivery?.revision ? excerpt(delivery.revision, 16) : undefined,
        text: excerpt(text, !query ? 150 : overview ? 200 : 480) })
    }
  }
  if (!query) return records
  if (overview) {
    // Give each workstream and each signer a turn before filling the page with older entries.
    const notes = records.filter(row => row.ref.startsWith('board:'))
    const reports = records.slice(notes.length)
    records.length = 0
    for (const [i, note] of notes.entries()) {
      records.push(note)
      if (reports[i]) records.push(reports[i])
    }
    records.push(...reports.slice(notes.length))
  }
  let bytes = 256
  return records.filter(row => {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1
    return bytes <= 4096
  })
}
