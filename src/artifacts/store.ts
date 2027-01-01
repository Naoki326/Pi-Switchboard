import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { parseArtifact, type ArtifactDraft } from './contract.ts'

export function installArtifacts(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS artifact_drafts (
      runId TEXT PRIMARY KEY REFERENCES runs, attempt TEXT NOT NULL, manifest TEXT, digest TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS artifacts (
      runId TEXT PRIMARY KEY REFERENCES runs, taskId INTEGER NOT NULL REFERENCES tasks,
      cycle INTEGER NOT NULL, author TEXT NOT NULL, projectId INTEGER, revision TEXT,
      manifest TEXT NOT NULL, digest TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS artifact_deliveries (
      runId TEXT PRIMARY KEY REFERENCES runs
    ) STRICT;
    CREATE TABLE IF NOT EXISTS artifact_versions (
      versionId TEXT PRIMARY KEY, artifactId TEXT NOT NULL, parentVersionId TEXT,
      title TEXT NOT NULL, author TEXT NOT NULL, digest TEXT NOT NULL, createdAt TEXT NOT NULL,
      projectId INTEGER, kind TEXT NOT NULL, runId TEXT UNIQUE, taskId INTEGER,
      requestId TEXT UNIQUE, requestDigest TEXT, manifest TEXT,
      UNIQUE(artifactId, versionId),
      FOREIGN KEY(artifactId,parentVersionId) REFERENCES artifact_versions(artifactId,versionId)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS artifact_assets (
      runId TEXT NOT NULL REFERENCES artifacts, assetId TEXT NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY(runId,assetId)
    ) STRICT;
  `)
}

export const contentDigest = (content: string) => createHash('sha256').update(content).digest('hex')

export type Snapshot = {
  runId: string; taskId: number; cycle: number; author: string
  projectId: number | null; revision: string | null; digest: string; draft: ArtifactDraft
}

export function hasArtifact(db: DatabaseSync, runId: string) {
  return !!db.prepare(`SELECT 1 FROM artifact_deliveries WHERE runId=:id
    UNION ALL SELECT 1 FROM artifacts WHERE runId=:id
    UNION ALL SELECT 1 FROM artifact_versions WHERE runId=:id AND kind='snapshot'`).get({ id: runId })
}

export function snapshot(db: DatabaseSync, runId: string): Snapshot | undefined {
  const row = db.prepare('SELECT * FROM artifacts WHERE runId=?').get(runId)
  if (!row) {
    if (hasArtifact(db, runId)) throw Error('作品清单缺失')
    return
  }
  const { manifest, ...identity } = row
  if (typeof manifest !== 'string' || contentDigest(manifest) !== row.digest) throw Error('作品清单校验失败')
  return { ...identity, draft: parseArtifact(JSON.parse(manifest)) } as Snapshot
}

export function checkBasis(db: DatabaseSync, taskId: number, draft: ArtifactDraft) {
  for (const ref of draft.basis ?? []) {
    if ('assetId' in ref) continue
    const source = db.prepare('SELECT digest FROM artifacts WHERE taskId=? AND runId=?').get(taskId, ref.runId)
    if (source?.digest !== ref.digest) throw Error('basis: 本工作没有对应版本的底稿，请核对交付编号和散列或封存底稿')
  }
}
