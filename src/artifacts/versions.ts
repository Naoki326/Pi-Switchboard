import type { DatabaseSync } from 'node:sqlite'
import { parseArtifact, type ArtifactDraft } from './contract.ts'
import { contentDigest } from './store.ts'

export type VersionRef = { artifactId: string; versionId: string }
export type ArtifactVersion = VersionRef & {
  parentVersionId: string | null; title: string; author: string; digest: string; createdAt: string; projectId: number | null
} & ({ kind: 'document'; runId: null; taskId: null } | { kind: 'legacy' | 'snapshot'; runId: string; taskId: number })

const metadata = 'artifactId,versionId,parentVersionId,title,author,digest,createdAt,projectId,kind,runId,taskId'

export function installVersions(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS artifact_versions (
    versionId TEXT PRIMARY KEY, artifactId TEXT NOT NULL, parentVersionId TEXT,
    title TEXT NOT NULL, author TEXT NOT NULL, digest TEXT NOT NULL, createdAt TEXT NOT NULL,
    projectId INTEGER, kind TEXT NOT NULL, runId TEXT UNIQUE, taskId INTEGER,
    requestId TEXT UNIQUE, requestDigest TEXT, manifest TEXT,
    UNIQUE(artifactId, versionId),
    FOREIGN KEY(artifactId,parentVersionId) REFERENCES artifact_versions(artifactId,versionId)
  ) STRICT`)
}

export function listVersions(db: DatabaseSync) {
  return db.prepare(`SELECT ${metadata} FROM artifact_versions ORDER BY createdAt DESC, rowid DESC`).all() as ArtifactVersion[]
}

export function readVersion(db: DatabaseSync, ref: VersionRef): ArtifactVersion & { draft: ArtifactDraft } {
  const row = db.prepare(`SELECT ${metadata},manifest FROM artifact_versions WHERE artifactId=? AND versionId=?`)
    .get(ref.artifactId, ref.versionId) as (ArtifactVersion & { manifest: string | null }) | undefined
  if (!row) throw Error('找不到指定的作品版本')
  const { manifest, ...version } = row
  if (!manifest || contentDigest(manifest) !== version.digest) throw Error('文稿原件缺失或损坏')
  return { ...version, draft: parseArtifact(JSON.parse(manifest)) }
}

type DocumentInput = { requestId: string; title: string; text: string; projectId?: number | null; parent?: VersionRef }

export function saveDocument(db: DatabaseSync, input: DocumentInput) {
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
  const prior = db.prepare(`SELECT ${metadata},requestDigest FROM artifact_versions WHERE requestId=?`).get(requestId)
  if (prior) {
    const { requestDigest: saved, ...receipt } = prior
    if (saved !== requestDigest) throw Object.assign(Error('同一请求编号不能保存不同文稿或来源'), { status: 409 })
    return receipt as ArtifactVersion
  }
  const source = parent && readVersion(db, parent)
  if (source && input.projectId !== undefined && input.projectId !== source.projectId) throw Error('候选不能改变原作品项目')
  const projectId = source ? source.projectId : input.projectId ?? null
  if (!source && projectId !== null && (!Number.isSafeInteger(projectId) || !db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)))
    throw Error('找不到指定项目')
  return db.prepare(`INSERT INTO artifact_versions(artifactId,versionId,parentVersionId,title,author,digest,createdAt,projectId,kind,
    requestId,requestDigest,manifest) VALUES(?,?,?,?,'我',?,?,?,'document',?,?,?) RETURNING ${metadata}`)
    .get(source?.artifactId ?? crypto.randomUUID(), crypto.randomUUID(), source?.versionId ?? null, title,
      digest, new Date().toISOString(), projectId, requestId, requestDigest, manifest) as ArtifactVersion
}
