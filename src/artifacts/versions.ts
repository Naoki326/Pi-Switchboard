import type { DatabaseSync } from 'node:sqlite'
import { parseArtifact, type ArtifactDraft } from './contract.ts'
import { contentDigest, hasArtifact } from './store.ts'
import { artifactFor, sourceRecord, type Artifact } from './source.ts'
import { isSqliteBusy } from '../sqlite-lock.ts'
import { readAsset } from './assets.ts'
import { imageType } from '../report-image.ts'

export type VersionRef = { artifactId: string; versionId: string }
export type ArtifactVersion = VersionRef & {
  parentVersionId: string | null; title: string; author: string; digest: string; createdAt: string; projectId: number | null
} & ({ kind: 'document'; runId: null; taskId: null } | { kind: 'legacy' | 'snapshot'; runId: string; taskId: number })

const metadata = 'artifactId,versionId,parentVersionId,title,author,digest,createdAt,projectId,kind,runId,taskId'

export function installVersions(db: DatabaseSync) {
  const pending = db.prepare(`SELECT id FROM deliveries WHERE agentId IS NOT NULL
    UNION SELECT runId FROM artifacts UNION SELECT runId FROM artifact_deliveries
    EXCEPT SELECT runId FROM artifact_versions WHERE runId IS NOT NULL`).all()
  for (const { id } of pending) indexRecord(db, String(id))
}

// A run identifies one historical record, never a relationship between two records.
export function indexRecord(db: DatabaseSync, runId: string) {
  const row = sourceRecord(db, runId)
  if (!row) return
  const sealed = hasArtifact(db, runId)
  const document = db.prepare(`SELECT json_extract(fact,'$.versions.document') AS ref FROM delivery_submissions
    WHERE runId=?`).get(runId)?.ref
  const pinned = document ? JSON.parse(String(document)) : undefined
  if (!pinned && !sealed && (row.internal || typeof row.output !== 'string' || !row.output.trim())) return
  const saved = db.prepare('SELECT projectId,digest,manifest FROM artifacts WHERE runId=?').get(runId)
  const digest = pinned?.digest ?? (sealed ? String(saved?.digest ?? '') : contentDigest(String(row.output)))
  let title = String(row.goal)
  if (typeof saved?.manifest === 'string' && contentDigest(saved.manifest) === digest) {
    try { title = parseArtifact(JSON.parse(saved.manifest)).title } catch { /* Keep damaged records addressable. */ }
  }
  db.prepare(`INSERT INTO artifact_versions(${metadata}) VALUES(?,?,NULL,?,?,?,?,?,?,?,?)
    ON CONFLICT(runId) DO NOTHING`).run(pinned?.artifactId ?? crypto.randomUUID(), pinned?.versionId ?? crypto.randomUUID(), title, row.executor, digest,
      row.createdAt, sealed ? saved?.projectId ?? null : row.projectId, sealed ? 'snapshot' : 'legacy', runId, row.taskId)
}

export function listVersions(db: DatabaseSync) {
  return db.prepare(`SELECT ${metadata} FROM artifact_versions ORDER BY createdAt DESC, rowid DESC`).all() as ArtifactVersion[]
}

export function readVersion(db: DatabaseSync, ref: VersionRef): ArtifactVersion & { draft: ArtifactDraft } {
  const row = db.prepare(`SELECT ${metadata},manifest FROM artifact_versions WHERE artifactId=? AND versionId=?`)
    .get(ref.artifactId, ref.versionId) as (ArtifactVersion & { manifest: string | null }) | undefined
  if (!row) throw Error('找不到指定的作品版本')
  const { manifest, ...version } = row
  if (version.kind !== 'document') {
    const gap = version.kind === 'snapshot' ? '作品清单缺失、损坏或与原记录不符' : '报告原件缺失或已改变'
    let art: Artifact | undefined
    try { art = artifactFor(db, version.runId) } catch (error) {
      if (isSqliteBusy(error)) throw error
      throw Error(gap)
    }
    if (!art || art.kind !== version.kind || art.digest !== version.digest || art.author !== version.author || art.taskId !== version.taskId)
      throw Error(gap)
    return { ...version, draft: art.draft }
  }
  if (!manifest || contentDigest(manifest) !== version.digest) throw Error('文稿原件缺失或损坏')
  return { ...version, draft: parseArtifact(JSON.parse(manifest)) }
}

export async function openVersion(db: DatabaseSync, dir: string, ref: VersionRef) {
  const version = readVersion(db, ref)
  const gaps: string[] = []
  const missingAssetIds: string[] = []
  if (version.kind === 'snapshot') {
    const refs = new Map(db.prepare('SELECT assetId,digest FROM artifact_assets WHERE runId=?')
      .all(version.runId).map(row => [row.assetId, row.digest]))
    for (const asset of version.draft.assets) {
      const data = refs.get(asset.id) === asset.digest ? await readAsset(dir, version.taskId, asset).catch(() => null) : null
      if (!data || (asset.mediaType === 'image/png' && imageType(data) !== 'image/png')) {
        missingAssetIds.push(asset.id)
        gaps.push(`${asset.relation === 'work' ? '原件' : '附件'}「${asset.caption}」缺失或损坏`)
      }
    }
  }
  return { ...version, gaps, missingAssetIds }
}

type DocumentInput = { requestId: string; title: string; text: string; projectId?: number | null; parent?: VersionRef }

export async function saveDocument(db: DatabaseSync, dir: string, input: DocumentInput) {
  if (!input || Object.keys(input).some(k => !['requestId', 'title', 'text', 'projectId', 'parent'].includes(k)))
    throw Error('请提交文稿和明确的作品版本，不接受其他来源')
  const { requestId, title, text, parent } = input
  if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128) throw Error('需要有效的保存请求编号')
  if (parent !== undefined && (typeof parent?.artifactId !== 'string' || typeof parent.versionId !== 'string'))
    throw Error('需要指定作品和版本')
  const draft = parseArtifact({ formatVersion: 1, title, assets: [], sections: [
    { id: 'body', title: '正文', blocks: [{ id: 'text', kind: 'text', text }] },
  ] })
  const manifest = JSON.stringify(draft)
  const digest = contentDigest(manifest)
  const requestDigest = contentDigest(JSON.stringify({ digest, projectId: input.projectId, artifact: parent?.artifactId, version: parent?.versionId }))
  function receipt() {
    const prior = db.prepare(`SELECT ${metadata},requestDigest FROM artifact_versions WHERE requestId=?`).get(requestId)
    if (!prior) return
    const { requestDigest: saved, ...version } = prior
    if (saved !== requestDigest) throw Object.assign(Error('同一请求编号不能保存不同文稿或来源'), { status: 409 })
    return version as ArtifactVersion
  }
  const prior = receipt()
  if (prior) return prior
  const source = parent && await openVersion(db, dir, parent)
  if (source) {
    const concurrent = receipt()
    if (concurrent) return concurrent
    if (source.gaps.length) throw Error(source.gaps.join('；'))
  }
  if (source && input.projectId !== undefined && input.projectId !== source.projectId) throw Error('候选不能改变原作品项目')
  const projectId = source ? source.projectId : input.projectId ?? null
  if (!source && projectId !== null && (!Number.isSafeInteger(projectId) || !db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)))
    throw Error('找不到指定项目')
  return db.prepare(`INSERT INTO artifact_versions(artifactId,versionId,parentVersionId,title,author,digest,createdAt,projectId,kind,
    requestId,requestDigest,manifest) VALUES(?,?,?,?,'我',?,?,?,'document',?,?,?) RETURNING ${metadata}`)
    .get(source?.artifactId ?? crypto.randomUUID(), crypto.randomUUID(), source?.versionId ?? null, title,
      digest, new Date().toISOString(), projectId, requestId, requestDigest, manifest) as ArtifactVersion
}
