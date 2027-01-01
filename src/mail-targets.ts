import type { DatabaseSync } from 'node:sqlite'
import type { Mail } from './mail.ts'
import type { ContextReference } from './mail-references.ts'
import { workReference } from './mail-work.ts'

function object(ref: ContextReference) {
  switch (ref.kind) {
    case 'message': return `message:${ref.mailId}`
    case 'document': return `document:${ref.artifactId}`
    case 'evidence': return `evidence:${ref.taskId}`
    case 'work': return `work:${ref.taskId}`
    case 'member': return `member:${ref.agentId}`
    case 'clip': return 'clip'
  }
}

export function mailTargets(db: DatabaseSync, source: Mail, branch: Mail[]) {
  const letters = [source, ...branch.slice(branch.indexOf(source) + 1)]
  const selected = new Map<number, Set<string>>()
  function add(taskId: number, runId?: string) {
    const runs = selected.get(taskId) ?? new Set<string>()
    if (runId) runs.add(runId)
    selected.set(taskId, runs)
  }
  for (const id of workReference(source.question, undefined, () => undefined).ids) add(id)
  if (source.context?.taskId) add(source.context.taskId, source.context.runId)
  for (const ref of source.context?.references ?? []) {
    if (ref.kind === 'work') add(ref.taskId)
    if (ref.kind === 'evidence') add(ref.taskId, ref.runId)
    if (ref.kind === 'document') {
      const row = db.prepare('SELECT taskId,runId FROM artifact_versions WHERE artifactId=? AND versionId=?').get(ref.artifactId, ref.versionId)
      if (row?.taskId) add(Number(row.taskId), String(row.runId))
    }
  }
  function check(taskId: number, runId?: string) {
    const runs = selected.get(taskId)
    if (selected.size && !runs || runId && runs?.size && !runs.has(runId)) throw Error('请重读本轮信件所选的工作与版本')
  }
  function reference(index: number, mailId = source.id): ContextReference {
    const position = letters.findIndex(m => m.id === mailId)
    const context = letters[position]?.context
    const ref = context?.references?.[index - 1]
    if (!ref) {
      if (index !== 1 || !context?.taskId) throw Error('本分支没有这处引用')
      const { taskId, runId, selection } = context
      if (runId) return { kind: 'evidence', taskId, runId, start: selection?.start ?? 0, excerpt: selection?.excerpt ?? '' }
      return { kind: 'work', taskId, excerpt: selection?.excerpt ?? '' }
    }
    // The same source may have been reselected more narrowly on a later turn.
    if (letters.slice(0, position).some(m => m.context?.references?.some(r => object(r) === object(ref))))
      throw Error('已有重新选取的材料，请按新选段核对')
    return ref
  }
  function candidates() {
    return letters.flatMap(m => {
      const refs = m.context?.references ?? []
      if (!refs.length && !m.context?.taskId && !m.dispositions) return []
      return [{ mailId: m.id, taskId: m.context?.taskId, runId: m.context?.runId, receipts: m.dispositions,
        references: refs.map((ref, i) => ({ reference: i + 1, kind: ref.kind, excerpt: ref.excerpt.slice(0, 80) })) }]
    })
  }
  return { check, reference, candidates, explicit: selected }
}
