import { compatibleSession, readSession, selectSession, sessionHandoff, sessionWriter, type SessionPin } from './native-session.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { SessionManager, type SessionEntry } from '@earendil-works/pi-coding-agent'
import type { Run } from './model.ts'
import { receivedAttempt } from './run-context.ts'

const transient = (error: unknown) => ['EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE', 'ETIMEDOUT', 'EACCES', 'EPERM']
  .includes(String((error as NodeJS.ErrnoException).code))
const lastDelay = 1600

// A receipt identifies the first matching input below its marker, not the file tail.
function deliveredInput(entries: SessionEntry[], id: string) {
  const pending = new Map<string, SessionEntry>()
  let found: string | undefined
  for (const entry of entries) {
    if (entry.type === 'custom' && entry.customType === 'switchboard.attempt') {
      pending.set(entry.id, entry)
      continue
    }
    const attempt = entry.parentId && pending.get(entry.parentId)
    if (!attempt) continue
    if (entry.type === 'message' && entry.message.role === 'user') {
      if (!receivedAttempt([attempt, entry], id)) continue
      if (found) return
      found = entry.id
    } else pending.set(entry.id, attempt)
  }
  return found
}

export function reconcileMessages(db: DatabaseSync, dir: string) {
  for (const row of db.prepare(`SELECT id,file,cwd,sessionId FROM runs WHERE promptDeliveryState IN ('unknown','received')
    AND sessionLeaf IS NULL AND status IN ('interrupted','failed')`).all()) {
    // Only re-read the receipt. No model, tool or business dispatch in a timer.
    function probe(wait: number) {
      let entries
      try { entries = readSession(dir, String(row.file), row.sessionId, String(row.cwd ?? dir)) }
      catch (error) {
        if (transient(error) && wait <= lastDelay) setTimeout(probe, wait, wait * 2).unref()
        return
      }
      if (typeof entries === 'string') return
      const input = deliveredInput(entries, String(row.id))
      if (input) db.prepare(`UPDATE runs SET promptDeliveryState='received', sessionLeaf=? WHERE id=?
        AND sessionLeaf IS NULL AND status IN ('interrupted','failed') AND sessionId=? AND file=?`).run(input, row.id, row.sessionId, row.file)
    }
    probe(100)
  }
}

// Only a recorded Run can supply a session. In particular, a code tree may
// belong to several deliveries with different conversations.
export async function openRunSession(db: DatabaseSync, dir: string, cwd: string, id: string, signal: AbortSignal, pin?: SessionPin) {
  for (let wait = 100; ; wait *= 2) {
    signal.throwIfAborted()
    try { return reserveSession(db, dir, cwd, id, pin) } catch (error) {
      if (!transient(error)) throw error
      if (wait > lastDelay) throw Error('原会话仍被占用或暂不可读，未投递。请核对写入者和文件后继续。')
      db.prepare("UPDATE runs SET lastActivity='会话占用或暂不可读，稍后重试恢复（未投递）' WHERE id=?").run(id)
      await delay(wait, undefined, { signal })
      db.prepare('UPDATE runs SET lastActivity=NULL WHERE id=?').run(id)
    }
  }
}

function reserveSession(db: DatabaseSync, dir: string, cwd: string, id: string, pin?: SessionPin) {
  const owner = { kind: 'run' as const, id }
  const folder = join(dir, 'sessions')
  // The service owns writer.sqlite exclusively. Check and register synchronously,
  // before SDK setup can yield or write anything; ending the Run releases it.
  function reserve(manager: SessionManager, mode: NonNullable<Run['sessionMode']> | null) {
    const saved = db.prepare(`UPDATE runs SET sessionId=?, file=? WHERE id=? AND status='running' AND sessionId IS NULL`)
      .run(manager.getSessionId(), manager.getSessionFile()!, id)
    if (!saved.changes) throw Error('本次执行已停止或已持有会话')
    return { ...sessionHandoff(db, owner, manager, pin), mode }
  }
  function rebuild(reason: string, mode: 'rebuild' | 'separate' = 'rebuild') {
    db.prepare("UPDATE runs SET recovery=coalesce(recovery || '。','') || ? WHERE id=?").run(
      `${reason}。已按工作要求、黑板和所选成果重建，原私有过程无法恢复。请核对新结果。`, id)
    return reserve(SessionManager.create(cwd, folder), mode)
  }
  const source = db.prepare(`SELECT r.sessionFrom, r.retryOf, s.status, s.contextLost, s.id, s.file, s.sessionId, s.sessionLeaf,
      s.ownerChangeId IS r.ownerChangeId AND r.ownerChangeId IS
        (SELECT max(id) FROM team_changes WHERE taskId=r.taskId AND kind='transfer') AS samePeriod,
      s.ownerChangeId, s.promptDeliveryState, s.id=r.sourceRunId AS selected
    FROM runs r LEFT JOIN runs s ON s.id=r.sessionFrom AND s.taskId=r.taskId
      AND s.agentId=r.agentId
      AND s.access IS r.access AND s.cwd IS r.cwd AND s.parentRunId IS r.parentRunId
      AND (r.cwd IS NULL OR EXISTS (SELECT 1 FROM run_resources a JOIN run_resources b
        ON a.resourceId=b.resourceId AND a.revision=b.revision WHERE a.runId=r.id AND b.runId=s.id))
      AND (r.parentRunId IS NULL OR (s.id=r.resumedFrom AND s.assignment=r.assignment AND s.transferId=r.transferId))
    WHERE r.id=?`).get(id)!
  if (!source.sessionFrom) return reserve(SessionManager.create(cwd, folder), null)
  if (!source.id) return rebuild('原执行的成员、范围或工作目录不匹配', 'separate')
  if (!source.samePeriod) {
    if (source.ownerChangeId === null && (!source.promptDeliveryState || !source.sessionLeaf)) {
      return rebuild('旧执行未记录可靠的负责人交接批次，无法核实历史会话位置')
    }
    return rebuild('负责人任期已变更', 'separate')
  }
  if (source.contextLost) return rebuild('原上下文溢出，无法靠压缩继续')
  if (source.status === 'interrupted') return rebuild('原会话写入者状态未知')
  if (!['succeeded', 'failed', 'stopped'].includes(String(source.status))) return rebuild('原执行未确认结束')
  if (!source.sessionLeaf) return rebuild('旧执行未记录可靠会话位置')
  const file = String(source.file)
  const writer = sessionWriter(db, 'run', String(source.sessionId), file)
  if (writer === 'unknown') return rebuild('原会话写入者状态未知')
  if (writer === 'busy' && source.retryOf) throw Object.assign(Error('原会话仍有写入者'), { code: 'EBUSY' })
  const selected = selectSession(dir, cwd, file, String(source.sessionId), String(source.sessionLeaf), writer === 'busy')
  if (typeof selected === 'string') return rebuild(selected)
  const branch = selected.path
  const end = branch.at(-1)
  // A stopped or failed snapshot can have a recorded prompt but no success marker.
  const verified = source.status === 'succeeded'
    ? end?.type === 'custom' && end.customType === 'switchboard.run' && end.data === source.id
    : (source.selected || source.retryOf) && source.promptDeliveryState === 'received' && receivedAttempt(branch, String(source.id))
  if (!verified || !branch.some(e => e.type === 'message' && e.message.role === 'user') ||
      branch.some(e => e.type === 'custom' && ['switchboard.mail', 'switchboard.mail.begin'].includes(e.customType))) {
    return rebuild('无法核实原会话或执行结束位置')
  }
  if (!compatibleSession(db, owner, String(source.id), file, String(source.sessionId), branch, pin)) {
    return rebuild('旧会话缺少回收证明或方法、环境与任期不符')
  }
  const manager = selected.open()
  return reserve(manager, manager.getSessionId() === source.sessionId ? 'resume' : 'fork')
}
