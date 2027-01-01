import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { revisionFor } from './versions.ts'
import { selectResource } from './project-resources.ts'

const releaseId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const directoryMismatch = '发布时的项目目录与执行目录'

function switchBackup(root: string, id: string) {
  if (!releaseId.test(id)) throw Error('发布编号无效')
  const file = join(root, '.scratch', 'backups', 'release-' + id, '.switchboard', 'board.sqlite')
  if (realpathSync.native(file) !== file) throw Error('备份路径已变化')
  return new DatabaseSync(file, { readOnly: true })
}

// Read each switch in its own schema. Never upgrade a backup or borrow today's registration.
function registrations(db: DatabaseSync) {
  const legacy = db.prepare("SELECT 1 FROM pragma_table_info('projects') WHERE name='path'").get()
  return legacy ? { all: 'projects', sources: 'projects', match: '' } : {
    all: '(SELECT projectId id,path FROM project_resources WHERE removed=0)',
    sources: 'run_sources', match: 'AND p.runId=d.id',
  }
}

// The workbench may already have moved when this version was published. Only
// consult the preceding successful switch, agreed by both ledgers. Never search
// arbitrary backups for a favourable match, or infer ownership from a Git base.
function registrationIssue(db: DatabaseSync, before: DatabaseSync, root: string,
  row: Record<string, SQLOutputValue>, taskId: number, runId: string): string | null {
  const { all } = registrations(before)
  if (before.prepare(`SELECT 1 FROM ${all} WHERE path=?`).get(row.cwd)) return '发布时原执行目录登记在其他项目。'
  if (!before.prepare(`SELECT 1 FROM ${all} WHERE id=? AND path=?`).get(row.projectId, root)) return '发布时的登记目录也不是当前工作台目录。'
  const previous = `SELECT id,runId,revision FROM releases WHERE status='succeeded'
    AND rowid < (SELECT rowid FROM releases WHERE id=?) ORDER BY rowid DESC LIMIT 1`
  const prior = before.prepare(previous).get(row.id)
  if (!prior || typeof prior.id !== 'string') return '没有可核对的前次成功发布。'
  const live = db.prepare(previous).get(row.id)
  if (!live || live.id !== prior.id || live.runId !== prior.runId || live.revision !== prior.revision) {
    return '前次成功发布与现存记录不符。'
  }
  try {
    const earlier = switchBackup(root, prior.id)
    try {
      // Require the complete selected delivery under the original registration,
      // not just an older project with a familiar name or a matching directory.
      const schema = registrations(earlier)
      const match = earlier.prepare(`SELECT 1 FROM deliveries d JOIN revisions v ON v.runId=d.id
        JOIN tasks t ON t.id=d.taskId JOIN ${schema.sources} p ON p.id=t.projectId AND p.path=d.cwd ${schema.match}
        JOIN releases a ON a.id=? AND a.status='switching' AND a.runId=? AND a.revision=?
        JOIN runs r ON r.id=a.runId AND r.revision=a.revision AND r.cwd=p.path
        JOIN tasks owner ON owner.id=r.taskId AND owner.projectId=p.id
        WHERE p.id=? AND d.taskId=? AND d.id=? AND d.access='develop' AND d.agentId IS NOT NULL
          AND d.cwd=? AND d.revision=? AND v.data=? AND d.endedAt<=a.updatedAt
          AND NOT EXISTS (SELECT 1 FROM ${schema.all} WHERE path=?)
          AND ${schema.match ? 'EXISTS (SELECT 1 FROM run_sources x WHERE x.runId=r.id AND x.resourceId=p.resourceId AND x.revision=p.revision)' : '1'}
          AND NOT EXISTS (SELECT 1 FROM releases WHERE id=?)`)
        .get(prior.id, prior.runId, prior.revision, row.projectId, taskId, runId, row.cwd, row.revision, row.data, root, row.id)
      return match ? null : '前次切换备份不能证明这次交付的原登记。'
    } finally { earlier.close() }
  } catch { return '前次切换备份缺失或无法核对。' }
}

// Only the local workbench's own switch-time records can attest to a former
// registration. Neither a successful release nor a similar directory is proof.
export function releaseOrigin(db: DatabaseSync, taskId: number, runId: string): {
  origin: string; mismatches?: string[]; registration?: 'earlier-switch'; registrationIssue?: string
} {
  const row = db.prepare(`SELECT a.id,t.projectId,p.path,d.cwd,d.revision,v.data FROM deliveries d
    JOIN tasks t ON d.taskId=t.id JOIN project_scopes p ON p.id=t.projectId JOIN revisions v ON v.runId=d.id
    JOIN releases a ON a.runId=d.id AND a.revision=d.revision
    WHERE d.taskId=? AND d.id=? AND d.access='develop' AND d.agentId IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM project_resources WHERE path=d.cwd AND removed=0)
      AND NOT EXISTS (SELECT 1 FROM run_resources b WHERE b.runId=d.id AND b.projectId IS NOT t.projectId)
      AND a.status='succeeded' AND a.rowid=(SELECT MAX(rowid) FROM releases WHERE runId=d.id)`)
    .get(taskId, runId)
  if (!row || typeof row.id !== 'string' || !releaseId.test(row.id)) return { origin: 'unverified' }
  if (!row.cwd) return { origin: 'missing-directory' }
  try {
    const root = realpathSync.native(process.cwd())
    const database = db.location()
    if (!database || row.path !== root || process.env.SWITCHBOARD_LAB === '1' || process.env.SWITCHBOARD_PRACTICE === '1' ||
        realpathSync.native(database) !== join(root, '.switchboard', 'board.sqlite')) return { origin: 'not-workbench' }
    if (selectResource(db, Number(row.projectId))?.path !== root) return { origin: 'unverified' }
    if (revisionFor(db, runId, taskId)?.tree !== row.revision) return { origin: 'snapshot-mismatch' }
    const before = switchBackup(root, row.id)
    try {
      // Require both the original project ID and its registered path. Only fixed
      // labels leave the backup; a missing row, NULL or any non-1 result fails closed.
      const schema = registrations(before)
      const proof = before.prepare(`SELECT a.status='switching' AS "发布切换状态",
        r.taskId=? AS "工作编号", r.status='succeeded' AND r.access='develop' AS "开发执行状态",
        t.projectId=? AS "项目编号", p.path=r.cwd AS "${directoryMismatch}",
        r.cwd=? AS "备份与现存记录中的执行目录", r.revision=a.revision AS "发布版本",
        r.revision=? AS "交付版本", v.data=? AS "快照记录"
        FROM releases a JOIN runs r ON r.id=a.runId JOIN tasks t ON t.id=r.taskId
        LEFT JOIN ${schema.sources} p ON p.id=t.projectId ${schema.match ? 'AND p.runId=r.id' : ''} LEFT JOIN revisions v ON v.runId=r.id
        WHERE a.id=? AND r.id=?`)
        .get(taskId, row.projectId, row.cwd, row.revision, row.data, row.id, runId)
      const mismatches = proof ? Object.keys(proof).filter(key => proof[key] !== 1) : ['发布、工作与执行的关联']
      if (!mismatches.length) return { origin: 'verified' }
      if (mismatches.length === 1 && mismatches[0] === directoryMismatch) {
        const issue = registrationIssue(db, before, root, row, taskId, runId)
        if (issue === null) return { origin: 'verified', registration: 'earlier-switch' }
        return { origin: 'backup-mismatch', mismatches, registrationIssue: issue }
      }
      return { origin: 'backup-mismatch', mismatches }
    } finally { before.close() }
  } catch (error) {
    return { origin: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'backup-missing' : 'unverified' }
  }
}
