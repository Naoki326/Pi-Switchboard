import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { revisionFor } from './versions.ts'

// Only the local workbench's own switch-time record can attest to a former
// registration. Neither a successful release nor a similar directory is proof.
export function releaseOrigin(db: DatabaseSync, taskId: number, runId: string) {
  const row = db.prepare(`SELECT a.id,t.projectId,p.path,d.cwd,d.revision,v.data FROM deliveries d
    JOIN tasks t ON d.taskId=t.id JOIN projects p ON p.id=t.projectId JOIN revisions v ON v.runId=d.id
    JOIN releases a ON a.runId=d.id AND a.revision=d.revision
    WHERE d.taskId=? AND d.id=? AND d.access='develop' AND d.agentId IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM projects WHERE path=d.cwd)
      AND a.status='succeeded' AND a.rowid=(SELECT MAX(rowid) FROM releases WHERE runId=d.id)`)
    .get(taskId, runId)
  if (!row || typeof row.id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(row.id)) return 'unverified'
  if (!row.cwd) return 'missing-directory'
  try {
    const root = realpathSync.native(process.cwd())
    const database = db.location()
    if (!database || row.path !== root || process.env.SWITCHBOARD_LAB === '1' || process.env.SWITCHBOARD_PRACTICE === '1' ||
        realpathSync.native(database) !== join(root, '.switchboard', 'board.sqlite')) return 'not-workbench'
    if (revisionFor(db, runId, taskId)?.tree !== row.revision) return 'snapshot-mismatch'
    const file = join(root, '.scratch', 'backups', 'release-' + row.id, '.switchboard', 'board.sqlite')
    if (realpathSync.native(file) !== file) return 'unverified'
    const before = new DatabaseSync(file, { readOnly: true })
    try {
      // Match the original project ID *and* its original path, not the task's
      // current association alone. No backup paths or contents leave this check.
      const proof = before.prepare(`SELECT 1 FROM releases a JOIN runs r ON r.id=a.runId AND r.revision=a.revision
        JOIN tasks t ON t.id=r.taskId JOIN projects p ON p.id=t.projectId AND p.path=r.cwd
        JOIN revisions v ON v.runId=r.id WHERE a.id=? AND a.status='switching' AND r.taskId=? AND r.id=?
        AND r.status='succeeded' AND r.access='develop' AND p.id=? AND r.cwd=? AND r.revision=? AND v.data=?`)
        .get(row.id, taskId, runId, row.projectId, row.cwd, row.revision, row.data)
      return proof ? 'verified' : 'backup-mismatch'
    } finally { before.close() }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'backup-missing' : 'unverified'
  }
}
