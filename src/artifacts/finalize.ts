import type { DatabaseSync } from 'node:sqlite'
import { isStage } from '../delivery-facts.ts'
import { collectAssets, readAsset, type AssetSource } from './assets.ts'
import { readArtifactDraft } from './contract.ts'
import { checkBasis, contentDigest } from './store.ts'
import { indexRecord } from './versions.ts'

export async function prepareArtifact(db: DatabaseSync, dir: string, runId: string,
  source: AssetSource | undefined, value: unknown, paths: Record<string, string> = {}) {
  const attempt = crypto.randomUUID()
  const row = db.prepare(`INSERT INTO artifact_drafts(runId,attempt)
    SELECT id,? FROM runs WHERE id=? AND status='running' AND (parentRunId IS NULL OR (assignment IS NOT NULL AND transferId IS NOT NULL AND EXISTS (SELECT 1 FROM tasks WHERE id=runs.taskId AND parentTaskId IS NOT NULL)))
    ON CONFLICT(runId) DO UPDATE SET attempt=excluded.attempt, manifest=NULL, digest=NULL
    RETURNING (SELECT taskId FROM runs WHERE id=?) AS taskId`).get(attempt, runId, runId)
  if (!row) throw Error('只能在本次正式执行期间暂存作品')
  const { draft, warnings } = readArtifactDraft(value)
  if (!paths || typeof paths !== 'object' || Array.isArray(paths) || Object.values(paths).some(path => typeof path !== 'string'))
    throw Error('paths: 需要资源 ID 到副本相对路径的 JSON 对象')
  const taskId = Number(row.taskId)
  checkBasis(db, taskId, draft)
  await collectAssets(dir, taskId, source, draft.assets, paths)
  const manifest = JSON.stringify(draft)
  const digest = contentDigest(manifest)
  const result = db.prepare(`UPDATE artifact_drafts SET manifest=?,digest=? WHERE runId=? AND attempt=?
    AND EXISTS (SELECT 1 FROM runs WHERE id=? AND status='running')`).run(manifest,digest,runId,attempt,runId)
  if (!result.changes) throw Error('执行已结束或已有更新的草稿')
  return { digest, warnings: warnings.map(w => w.message) }
}

export function retryArtifact(db: DatabaseSync, runId: string) {
  // A failed replacement leaves a null draft. Carry that state too, never an older success.
  db.prepare(`INSERT INTO artifact_drafts(runId,attempt,manifest,digest)
    SELECT r.id,?,d.manifest,d.digest FROM runs r JOIN runs prior ON prior.id=r.retryOf
    JOIN artifact_drafts d ON d.runId=prior.id
    WHERE r.id=? AND prior.status IN ('interrupted','failed') AND r.agentId=prior.agentId
      AND r.ownerChangeId IS prior.ownerChangeId AND r.taskId=prior.taskId
      AND r.workRevision=prior.workRevision AND r.cwd IS prior.cwd`).run(crypto.randomUUID(), runId)
}

export async function verifyDraft(db: DatabaseSync, dir: string, runId: string) {
  const row = db.prepare(`SELECT d.attempt,d.digest,d.manifest,r.taskId FROM artifact_drafts d
    JOIN runs r ON r.id=d.runId WHERE d.runId=?`).get(runId)
  if (!row) return
  if (typeof row.manifest !== 'string' || contentDigest(row.manifest) !== row.digest)
    throw Error('作品未封存，请修正 prepare_artifact 的错误并重新提交')
  const { draft } = readArtifactDraft(JSON.parse(row.manifest))
  for (const asset of draft.assets) await readAsset(dir, Number(row.taskId), asset)
  return { attempt: String(row.attempt), digest: String(row.digest), draft }
}

export function finalizeArtifact(db: DatabaseSync, runId: string, verified: Awaited<ReturnType<typeof verifyDraft>>) {
  if (!db.isTransaction) throw Error('作品必须随交付事务保存')
  if (!verified) return indexRecord(db, runId)
  const earlier = db.prepare('SELECT digest FROM artifacts WHERE runId=?').get(runId)
  if (earlier) {
    if (earlier.digest !== verified.digest) throw Error('该交付已经封存另一份作品')
    return
  }
  const internal = db.prepare('SELECT 1 FROM internal_runs WHERE runId=? UNION ALL SELECT 1 FROM runs WHERE id=? AND parentRunId IS NOT NULL AND assignment IS NOT NULL').get(runId,runId)
  const source = internal ? "(SELECT * FROM runs WHERE status='succeeded')" : 'deliveries'
  const row = db.prepare(`SELECT d.taskId,d.feedback,o.basis,g.gaps FROM ${source} d
    LEFT JOIN overall_deliveries o ON o.runId=d.id LEFT JOIN delivery_documentation g ON g.runId=d.id
    WHERE d.id=? AND d.agentId IS NOT NULL`).get(runId)
  if (!row || isStage({
    feedback: row.feedback ? JSON.parse(String(row.feedback)) : undefined,
    overall: row.basis ? JSON.parse(String(row.basis)) : undefined,
    documentGaps: Number(row.gaps),
  })) return
  const saved = db.prepare(`INSERT INTO artifacts(runId,taskId,cycle,author,projectId,revision,manifest,digest)
    SELECT d.id,d.taskId,d.cycle,d.executor,p.projectId,d.revision,s.manifest,s.digest
    FROM ${source} d JOIN artifact_drafts s ON s.runId=d.id LEFT JOIN run_resources p ON p.runId=d.id
    WHERE d.id=? AND s.attempt=? AND s.digest=?`).run(runId,verified.attempt,verified.digest)
  if (!saved.changes) throw Error('作品草稿已改变，不能交付未经核对的版本')
  db.prepare('INSERT INTO artifact_deliveries(runId) VALUES (?)').run(runId)
  const insert = db.prepare('INSERT INTO artifact_assets VALUES (?,?,?)')
  for (const asset of verified.draft.assets) insert.run(runId,asset.id,asset.digest)
  db.prepare('DELETE FROM artifact_drafts WHERE runId=?').run(runId)
  indexRecord(db, runId)
}
