import type { DatabaseSync } from 'node:sqlite'
import { finalizeArtifact, type verifyDraft } from './artifacts/finalize.ts'
import { installVersions, type VersionRef } from './artifacts/versions.ts'
import { contentDigest } from './artifacts/store.ts'
import type { FeedbackAttempt, OverallDelivery } from './model.ts'
import { remainingItems } from './feedback-items.ts'
import { requirementVersions } from './requirement-checks.ts'
import type { Requirement } from './requirements.ts'

export type Submission = {
  id: string; kind: 'historical' | 'stage' | 'formal'
  submitter: string; agentId: number | null; ownerChangeId: number | null
  taskRevision: string | null; requirements: Pick<Requirement, 'key' | 'decision' | 'text'>[]
  versions: { document?: VersionRef & { digest: string }; tree?: string; reportDigest?: string; candidateId?: string; originalRunId?: string }
  verification: string[]; gaps: string[]
}
export type Handback = { evidence: string; gaps: string[]; tree?: string; draftAttempt?: string }
type Draft = Awaited<ReturnType<typeof verifyDraft>>

// Freeze the exact pre-upgrade set before switching any reader. A legacy answer may itself be an accepted version.
export function installSubmissions(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='delivery_submissions'").get()) return
  db.exec(`CREATE TABLE delivery_submissions (
    runId TEXT PRIMARY KEY REFERENCES runs, fact TEXT NOT NULL CHECK(json_valid(fact)),
    id TEXT GENERATED ALWAYS AS (json_extract(fact,'$.id')) STORED UNIQUE NOT NULL,
    kind TEXT GENERATED ALWAYS AS (json_extract(fact,'$.kind')) STORED NOT NULL CHECK(kind IN ('historical','stage','formal'))
  ) STRICT;`)
  installVersions(db)
  const insert = db.prepare('INSERT INTO delivery_submissions(runId,fact) VALUES (?,?)')
  for (const r of db.prepare(`SELECT d.id,d.executor,d.agentId,d.ownerChangeId,d.revision,d.feedback,
    v.artifactId,v.versionId,v.digest,v.kind,json_extract(o.basis,'$.gaps') AS overallGaps,g.gaps AS documentGaps
    FROM deliveries d LEFT JOIN artifact_versions v ON v.runId=d.id
    LEFT JOIN overall_deliveries o ON o.runId=d.id LEFT JOIN delivery_documentation g ON g.runId=d.id`).iterate()) {
    const feedback = r.feedback ? JSON.parse(String(r.feedback)) : undefined
    const gaps: string[] = r.overallGaps ? JSON.parse(String(r.overallGaps)) : []
    if (r.documentGaps) gaps.push(`待核对 ${r.documentGaps} 处文档`)
    gaps.push(...remainingItems({ feedback }).map(i => `待补：${i.issue}`))
    const fact: Submission = { id: crypto.randomUUID(), kind: 'historical', submitter: String(r.executor),
      agentId: r.agentId as number | null, ownerChangeId: r.ownerChangeId as number | null, taskRevision: null, requirements: [],
      versions: { tree: r.revision ? String(r.revision) : undefined, reportDigest: r.kind === 'legacy' ? String(r.digest) : undefined,
        document: r.versionId ? {
        artifactId: String(r.artifactId), versionId: String(r.versionId), digest: String(r.digest) } : undefined },
      verification: [], gaps }
    insert.run(r.id, JSON.stringify(fact))
  }
  db.exec(`DROP VIEW deliveries;
    CREATE VIEW deliveries AS SELECT runs.* FROM runs JOIN delivery_submissions s ON s.runId=runs.id
      WHERE s.kind!='stage' AND json_array_length(s.fact,'$.gaps')=0
        AND NOT EXISTS (SELECT 1 FROM internal_runs i WHERE i.runId=runs.id);`)
}

export function verifyReport(db: DatabaseSync, runId: string, output: unknown) {
  const digest = db.prepare(`SELECT json_extract(fact,'$.versions.reportDigest') AS digest
    FROM delivery_submissions WHERE runId=?`).get(runId)?.digest
  if (digest && (typeof output !== 'string' || contentDigest(output) !== digest)) throw Error('报告原件缺失或已改变')
}

export function deliveryOutput(db: DatabaseSync, taskId: number, runId: string) {
  const delivery = db.prepare('SELECT output FROM deliveries WHERE taskId=? AND id=?').get(taskId, runId)
  if (delivery) verifyReport(db, runId, delivery.output)
  return delivery?.output
}

export function submitDelivery(db: DatabaseSync, runId: string, handback: Handback, draft: Draft,
  items: Requirement[], overall?: OverallDelivery, documentation: string[] = []) {
  if (!db.isTransaction) throw Error('交付与原件必须一起保存')
  const run = db.prepare(`SELECT r.executor,r.agentId,r.ownerChangeId,r.output,r.revision,r.feedback,
    (SELECT sourceRunId FROM runs WHERE id=json_extract(r.feedback,'$.id')) AS originalRunId
    FROM runs r JOIN tasks t ON t.id=r.taskId WHERE r.id=? AND r.parentRunId IS NULL AND r.nextStep IS NULL
      AND r.status='succeeded' AND r.workRevision=t.workRevision AND t.closedAt IS NULL AND t.canceledAt IS NULL
      AND (r.ownerChangeId IS (SELECT max(id) FROM team_changes WHERE taskId=t.id AND kind='transfer')
        OR (r.transferId IS NULL AND r.feedback IS NULL AND r.assignment IS NULL AND r.retryOf IS NULL
          AND NOT EXISTS (SELECT 1 FROM continuations c WHERE c.runId=r.id)))
      AND NOT EXISTS (SELECT 1 FROM internal_runs WHERE runId=r.id)
      AND NOT EXISTS (SELECT 1 FROM board WHERE runId=r.id AND kind='question')`).get(runId)
  if (!run) throw Error('交付对象或负责人已变化')
  if (handback.draftAttempt !== draft?.attempt) throw Error('提交后作品已改变，请重新核对')
  if (handback.tree && handback.tree !== db.prepare("SELECT json_extract(data,'$.tree') tree FROM revisions WHERE runId=?").get(runId)?.tree)
    throw Error('提交后代码版本已改变，请重新核对')
  const feedback: FeedbackAttempt | undefined = run.feedback ? JSON.parse(String(run.feedback)) : undefined
  if (feedback && !feedback.response) throw Error('尚未提交意见回应')
  if (!draft && !run.revision && !String(run.output ?? '').trim()) throw Error('交付缺少原件')
  const gaps = [...new Set([...handback.gaps, ...documentation, ...overall?.gaps ?? [],
    ...remainingItems({ feedback }).map(i => `待补：${i.issue}`)])]
  const fact: Submission = { id: crypto.randomUUID(), kind: gaps.length ? 'stage' : 'formal',
    submitter: String(run.executor), agentId: Number(run.agentId), ownerChangeId: run.ownerChangeId as number | null,
    taskRevision: requirementVersions(items), requirements: items.map(({ key, decision, text }) => ({ key, decision, text })),
    versions: { tree: handback.tree ?? (run.revision ? String(run.revision) : undefined), candidateId: overall?.candidateId,
      reportDigest: contentDigest(String(run.output)), originalRunId: run.originalRunId ? String(run.originalRunId) : undefined },
    verification: [handback.evidence, ...overall?.checks.map(c => c.evidence).filter((s): s is string => !!s) ?? []], gaps }
  db.prepare('INSERT INTO delivery_submissions(runId,fact) VALUES (?,?)').run(runId, JSON.stringify(fact))
  if (fact.kind === 'stage') return
  finalizeArtifact(db, runId, draft)
  const version = db.prepare('SELECT artifactId,versionId,digest FROM artifact_versions WHERE runId=?').get(runId)
  if (!version && (draft || !run.revision)) throw Error('交付原件未封存')
  if (version) {
    fact.versions.document = { artifactId: String(version.artifactId), versionId: String(version.versionId), digest: String(version.digest) }
    db.prepare('UPDATE delivery_submissions SET fact=? WHERE runId=?').run(JSON.stringify(fact), runId)
  }
}
