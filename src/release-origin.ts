import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { revisionFor } from './versions.ts'

// Only the local workbench's own switch-time record can attest to a former
// registration. Neither a successful release nor a similar directory is proof.
export function releaseOrigin(db: DatabaseSync, taskId: number, runId: string): { origin: string; mismatches?: string[] } {
  const row = db.prepare(`SELECT a.id,t.projectId,p.path,d.cwd,d.revision,v.data FROM deliveries d
    JOIN tasks t ON d.taskId=t.id JOIN projects p ON p.id=t.projectId JOIN revisions v ON v.runId=d.id
    JOIN releases a ON a.runId=d.id AND a.revision=d.revision
    WHERE d.taskId=? AND d.id=? AND d.access='develop' AND d.agentId IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM projects WHERE path=d.cwd)
      AND a.status='succeeded' AND a.rowid=(SELECT MAX(rowid) FROM releases WHERE runId=d.id)`)
    .get(taskId, runId)
  if (!row || typeof row.id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(row.id)) return { origin: 'unverified' }
  if (!row.cwd) return { origin: 'missing-directory' }
  try {
    const root = realpathSync.native(process.cwd())
    const database = db.location()
    if (!database || row.path !== root || process.env.SWITCHBOARD_LAB === '1' || process.env.SWITCHBOARD_PRACTICE === '1' ||
        realpathSync.native(database) !== join(root, '.switchboard', 'board.sqlite')) return { origin: 'not-workbench' }
    if (revisionFor(db, runId, taskId)?.tree !== row.revision) return { origin: 'snapshot-mismatch' }
    const file = join(root, '.scratch', 'backups', 'release-' + row.id, '.switchboard', 'board.sqlite')
    if (realpathSync.native(file) !== file) return { origin: 'unverified' }
    const before = new DatabaseSync(file, { readOnly: true })
    try {
      // Require both the original project ID and its registered path. Only fixed
      // labels leave the backup; a missing row, NULL or any non-1 result fails closed.
      const proof = before.prepare(`SELECT a.status='switching' AS "发布切换状态",
        r.taskId=? AS "工作编号", r.status='succeeded' AND r.access='develop' AS "开发执行状态",
        p.id=? AS "项目编号", p.path=r.cwd AS "发布时的项目目录与执行目录",
        r.cwd=? AS "备份与现存记录中的执行目录", r.revision=a.revision AS "发布版本",
        r.revision=? AS "交付版本", v.data=? AS "快照记录"
        FROM releases a JOIN runs r ON r.id=a.runId JOIN tasks t ON t.id=r.taskId
        LEFT JOIN projects p ON p.id=t.projectId LEFT JOIN revisions v ON v.runId=r.id
        WHERE a.id=? AND r.id=?`)
        .get(taskId, row.projectId, row.cwd, row.revision, row.data, row.id, runId)
      const mismatches = proof ? Object.keys(proof).filter(key => proof[key] !== 1) : ['发布、工作与执行的关联']
      return mismatches.length ? { origin: 'backup-mismatch', mismatches } : { origin: 'verified' }
    } finally { before.close() }
  } catch (error) {
    return { origin: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'backup-missing' : 'unverified' }
  }
}
