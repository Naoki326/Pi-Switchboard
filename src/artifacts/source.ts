import type { DatabaseSync } from 'node:sqlite'
import { isStage } from '../delivery-facts.ts'
import { legacyArtifact } from './legacy.ts'
import { contentDigest, snapshot, type Snapshot } from './store.ts'

export type Artifact = Snapshot & { kind: 'legacy' | 'snapshot' }
export class OriginalUnavailable extends Error {}

// Internal snapshots have their own identity and never become a task delivery.
export function sourceRecord(db: DatabaseSync, runId: string) {
  const row = db.prepare(`SELECT r.taskId,r.cycle,r.executor,r.revision,coalesce(r.endedAt,r.startedAt) AS createdAt,
    t.goal,CASE WHEN v.versionId IS NULL THEN p.projectId ELSE v.projectId END AS projectId,r.feedback,o.basis,g.gaps,
    v.digest AS pinnedDigest,v.kind AS pinnedKind,v.author AS pinnedAuthor,v.taskId AS pinnedTask,
    (i.runId IS NOT NULL OR (r.parentRunId IS NOT NULL AND r.assignment IS NOT NULL)) AS internal,
    CASE WHEN a.runId IS NULL THEN r.output END AS output
    FROM runs r JOIN tasks t ON t.id=r.taskId LEFT JOIN run_resources p ON p.runId=r.id
    LEFT JOIN internal_runs i ON i.runId=r.id LEFT JOIN artifact_versions v ON v.runId=r.id
    LEFT JOIN overall_deliveries o ON o.runId=r.id LEFT JOIN delivery_documentation g ON g.runId=r.id
    LEFT JOIN artifacts a ON a.runId=r.id WHERE r.id=? AND r.status='succeeded'
    AND (internal OR (r.agentId IS NOT NULL AND EXISTS (SELECT 1 FROM deliveries d WHERE d.id=r.id)))`).get(runId)
  if (!row || (!row.internal && isStage({
    feedback: row.feedback ? JSON.parse(String(row.feedback)) : undefined,
    overall: row.basis ? JSON.parse(String(row.basis)) : undefined,
    documentGaps: Number(row.gaps),
  }))) return
  return row
}

export function artifactFor(db: DatabaseSync, runId: string): Artifact | undefined {
  const row = sourceRecord(db, runId)
  if (!row) return
  if (row.pinnedKind && (row.pinnedAuthor !== row.executor || row.pinnedTask !== row.taskId))
    throw Error('作品署名或来源工作与原记录不符')
  const saved = snapshot(db, runId)
  if (saved) {
    if (row.pinnedKind && (row.pinnedKind !== 'snapshot' || saved.digest !== row.pinnedDigest || saved.projectId !== row.projectId))
      throw Error('作品清单与原记录不符')
    if (saved.taskId !== row.taskId || saved.cycle !== row.cycle || saved.author !== row.executor ||
        saved.revision !== row.revision) throw Error('作品与交付不匹配')
    return { ...saved, kind: 'snapshot' }
  }
  if (row.internal) return
  if (typeof row.output !== 'string') throw new OriginalUnavailable('报告原件缺失')
  const digest = contentDigest(row.output)
  if (row.pinnedKind && digest !== row.pinnedDigest) throw new OriginalUnavailable('报告原件已改变')
  const draft = legacyArtifact(runId, row.output, '原报告', digest)
  if (draft) return { kind: 'legacy', runId, taskId: Number(row.taskId), cycle: Number(row.cycle),
    author: String(row.executor), revision: row.revision as string | null, projectId: row.projectId as number | null, digest, draft }
}
