import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import type { Mail } from './mail.ts'
import { compatibleSession, installSessionHandoffs, selectSession, sessionHandoff, sessionWriter, type SessionPin } from './native-session.ts'

export function installMailSessions(db: DatabaseSync) {
  installSessionHandoffs(db)
  for (const column of ['sessionFile', 'sessionLeaf', 'sessionMode', 'recovery']) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('mail') WHERE name=?").get(column)) {
      db.exec(`ALTER TABLE mail ADD COLUMN ${column} TEXT`)
    }
  }
  db.exec("CREATE INDEX IF NOT EXISTS mail_writer ON mail(sessionId) WHERE status='running'")
}

// The saved leaf belongs to a successful letter, not to the latest writer of a topic.
// Check and reserve synchronously under the service's single database writer.
export function openMailSession(db: DatabaseSync, dir: string, cwd: string, mail: Mail, branch: Mail[], pin?: SessionPin, fresh?: SessionManager) {
  const owner = { kind: 'mail' as const, id: mail.id }
  const folder = join(dir, 'sessions')
  function reserve(manager: SessionManager, mode: Mail['sessionMode'], inherited?: Mail, reason?: string) {
    const saved = db.prepare(`UPDATE mail SET sessionId=?,sessionFile=?,sessionMode=?,recovery=? WHERE id=?
      AND status='running' AND sessionId IS NULL AND agentId=? AND replyTo IS ? AND taskId IS ? AND runId IS ? AND fromId IS ?`)
      .run(manager.getSessionId(), manager.getSessionFile()!, mode ?? null, reason ?? null, mail.id,
        mail.agentId, mail.replyTo, mail.taskId, mail.runId, mail.fromId)
    if (!saved.changes) throw Error('本次回信已停止、已持有会话或与当前对话不一致')
    return { ...sessionHandoff(db, owner, manager, pin), inherited }
  }
  function rebuild(reason: string) {
    return reserve(SessionManager.create(cwd, folder), 'rebuild', undefined,
      `${reason}。已按本分支问答重建，未恢复旧工具过程。`)
  }
  let prior = mail
  for (const ancestor of branch) {
    if (ancestor.id !== prior.replyTo || ancestor.id >= prior.id || ancestor.agentId !== mail.agentId ||
        ancestor.fromId !== null || ancestor.taskId !== mail.taskId || ancestor.runId !== mail.runId) throw Error('原对话分支已断开')
    prior = ancestor
  }
  if (prior.replyTo !== null) throw Error('原对话分支不完整')
  const parent = branch.find(m => m.sessionId)
  if (fresh) {
    if (!pin || branch.length || mail.fromId !== null || mail.taskId !== null || mail.runId !== null || cwd !== dir ||
        fresh.getCwd() !== dir || fresh.getLeafId() || fresh.getEntries().length || fresh.getHeader()?.parentSession) {
      throw Error('Pi 备用会话只适用于新私信')
    }
    return reserve(fresh, null)
  }
  if (!parent || mail.fromId !== null) return reserve(SessionManager.create(cwd, folder), null)
  const source = db.prepare(`SELECT sessionFile,sessionLeaf,status FROM mail WHERE id=? AND sessionId=?
    AND status IN ('succeeded','failed','interrupted','stopped') AND agentId=? AND taskId IS ? AND runId IS ? AND fromId IS NULL`)
    .get(parent.id, parent.sessionId!, mail.agentId, mail.taskId, mail.runId)
  if (!source) throw Error('会话来源与当前对话不一致')
  if (source.status === 'interrupted') return rebuild('上次中断，原会话写入者状态未知')
  if (!source.sessionFile || !source.sessionLeaf) return rebuild('旧回信没有会话位置')
  const file = String(source.sessionFile)
  const writer = sessionWriter(db, 'mail', parent.sessionId!, file)
  if (writer === 'unknown') return rebuild('原会话写入者状态未知')
  const selected = selectSession(dir, cwd, file, parent.sessionId!, String(source.sessionLeaf), writer === 'busy')
  if (typeof selected === 'string') return rebuild(selected)
  const path = selected.path
  const start = path.findLastIndex(e => e.type === 'custom' && e.customType === 'switchboard.mail.begin')
  const marker = path[start]
  if (marker?.type !== 'custom' || marker.data !== parent.id ||
      !path.slice(start + 1).some(e => e.type === 'message' && e.message.role === 'user')) {
    return rebuild('未核实上次请求的送达位置')
  }
  if (source.status === 'succeeded') {
    const end = path.at(-1)
    if (end?.type !== 'custom' || end.customType !== 'switchboard.mail' || end.data !== parent.id) {
      return rebuild('无法核实原回信位置')
    }
  }
  const expected = new Set(branch.map(m => m.id))
  if (path.some(e => e.type === 'custom' && (['switchboard.run', 'switchboard.attempt'].includes(e.customType) ||
      (['switchboard.mail', 'switchboard.mail.begin'].includes(e.customType) && !expected.has(Number(e.data)))))) {
    return rebuild('会话记录与回信分支不符')
  }
  if (!compatibleSession(db, owner, parent.id, file, parent.sessionId!, path, pin)) return rebuild('旧会话缺少回收证明或方法、环境与任期不符')
  const manager = selected.open()
  return reserve(manager, manager.getSessionId() === parent.sessionId ? 'resume' : 'fork', parent)
}
