import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import type { Mail } from './mail.ts'
import { copySession, readSession } from './run-session.ts'

export function installMailSessions(db: DatabaseSync) {
  for (const column of ['sessionFile', 'sessionLeaf', 'sessionMode', 'recovery']) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('mail') WHERE name=?").get(column)) {
      db.exec(`ALTER TABLE mail ADD COLUMN ${column} TEXT`)
    }
  }
  db.exec("CREATE INDEX IF NOT EXISTS mail_writer ON mail(sessionId) WHERE status='running'")
}

// The saved leaf belongs to a successful letter, not to the latest writer of a topic.
// Check and reserve synchronously under the service's single database writer.
export function openMailSession(db: DatabaseSync, dir: string, cwd: string, mail: Mail, branch: Mail[]) {
  const folder = join(dir, 'sessions')
  function reserve(manager: SessionManager, mode: Mail['sessionMode'], inherited?: Mail, reason?: string) {
    db.prepare('UPDATE mail SET sessionId=?,sessionFile=?,sessionMode=?,recovery=? WHERE id=?')
      .run(manager.getSessionId(), manager.getSessionFile()!, mode ?? null, reason ?? null, mail.id)
    return { manager, inherited }
  }
  function rebuild(reason: string) {
    return reserve(SessionManager.create(cwd, folder), 'rebuild', undefined,
      `${reason}。已按本分支问答重建，未恢复旧工具过程。`)
  }
  const parent = branch.find(m => m.sessionId)
  if (!parent || mail.fromId !== null) return reserve(SessionManager.create(cwd, folder), null)
  const source = db.prepare(`SELECT sessionFile,sessionLeaf FROM mail WHERE id=? AND sessionId=?
    AND status IN ('succeeded','failed','interrupted','stopped') AND agentId=? AND taskId IS ? AND runId IS ? AND fromId IS NULL`)
    .get(parent.id, parent.sessionId!, mail.agentId, mail.taskId, mail.runId)
  if (!source) throw Error('会话来源与当前对话不一致')
  const interrupted = parent.status !== 'succeeded'
  if (!source.sessionFile || (!interrupted && !source.sessionLeaf)) return rebuild('旧回信没有会话位置')
  const file = String(source.sessionFile)
  const checked = readSession(file, parent.sessionId, cwd)
  if (typeof checked === 'string') return rebuild(checked)
  const separate = db.prepare("SELECT 1 FROM mail WHERE sessionId=? AND status IN ('running','interrupted')").get(parent.sessionId!)
  const manager = separate ? copySession(cwd, folder, file, checked) : SessionManager.open(file, folder)
  const leaf = interrupted ? manager.getLeafId() : String(source.sessionLeaf)
  if (!leaf) return rebuild('没有原会话记录')
  if (interrupted) {
    // Recovery is explicit and single-shot. Never infer the receipt from an earlier user turn.
    const entries = manager.getBranch(leaf)
    const start = entries.findLastIndex(e => e.type === 'custom' && e.customType === 'switchboard.mail.begin')
    const marker = entries[start]
    if (marker?.type !== 'custom' || marker.data !== parent.id ||
        !entries.slice(start + 1).some(e => e.type === 'message' && e.message.role === 'user')) {
      return rebuild('未核实上次请求的送达位置')
    }
  } else {
    const end = manager.getEntry(leaf)
    if (end?.type !== 'custom' || end.customType !== 'switchboard.mail' || end.data !== parent.id) {
      return rebuild('无法核实原回信位置')
    }
  }
  const expected = new Set(branch.map(m => m.id))
  const path = manager.getBranch(leaf)
  if (!path.some(e => e.type === 'message' && e.message.role === 'user') ||
    path.some(e => e.type === 'custom' && ['switchboard.mail', 'switchboard.mail.begin'].includes(e.customType) && !expected.has(Number(e.data)))) {
    return rebuild('会话记录与回信分支不符')
  }
  if (manager.getLeafId() !== leaf) manager.createBranchedSession(leaf)
  return reserve(manager, manager.getSessionId() === parent.sessionId ? 'resume' : 'fork', parent)
}
