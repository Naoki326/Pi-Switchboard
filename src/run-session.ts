import { readFileSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { CURRENT_SESSION_VERSION, SessionManager, type SessionEntry } from '@earendil-works/pi-coding-agent'
import type { Run } from './model.ts'
import { receivedAttempt } from './run-context.ts'

// Pi skips malformed lines, migrates old files in place and follows parentId
// without a cycle guard. Validate the append-only log before opening it.
export function readSession(file: string, id: unknown, cwd: string): string | SessionEntry[] {
  let raw: string
  try { raw = readFileSync(file, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '原会话缺失'
    throw error
  }
  if (!raw.trim()) return '原会话为空'
  try {
    const [header, ...entries] = raw.trimEnd().split('\n').map(line => JSON.parse(line))
    if (header.type !== 'session' || header.version !== CURRENT_SESSION_VERSION || header.id !== id || header.cwd !== cwd) return '原会话标识或目录不匹配'
    const seen = new Set<string>()
    for (const entry of entries) {
      if (typeof entry.id !== 'string' || !entry.id || seen.has(entry.id) || !entry.type || entry.type === 'session' ||
          (entry.parentId !== null && !seen.has(entry.parentId))) return '原会话断链或循环'
      if (entry.type === 'message') {
        const { role, content } = entry.message
        if (!role || (typeof content !== 'string' && !Array.isArray(content)) ||
            (role === 'assistant' && !Array.isArray(content)) ||
            (Array.isArray(content) && content.some(part => !part?.type))) return '原会话消息损坏'
      }
      if (entry.type === 'custom' && ['switchboard.context', 'switchboard.attempt'].includes(entry.customType) &&
          (!entry.data?.changes || !entry.data.hash)) return '原会话同步记录损坏'
      if (entry.type === 'compaction' && (!seen.has(entry.firstKeptEntryId) || !entry.summary)) return '原会话压缩记录损坏'
      seen.add(entry.id)
    }
    return raw.endsWith('\n') ? entries : '原会话末行不完整'
  } catch { return '原会话 JSONL 损坏' }
}

// Opening a file in Pi can migrate it in place. Only give Pi the validated
// snapshot when the previous writer might still have the original open.
export function copySession(cwd: string, folder: string, file: string, entries: SessionEntry[]) {
  const copy = SessionManager.create(cwd, folder)
  const header = { ...copy.getHeader(), parentSession: file }
  const path = copy.getSessionFile()!
  writeFileSync(path, [header, ...entries].map(row => JSON.stringify(row)).join('\n') + '\n', { flag: 'wx', mode: 0o600 })
  return SessionManager.open(path, folder)
}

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
      try { entries = readSession(String(row.file), row.sessionId, String(row.cwd ?? dir)) }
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
export async function openRunSession(db: DatabaseSync, dir: string, cwd: string, id: string, signal: AbortSignal) {
  for (let wait = 100; ; wait *= 2) {
    signal.throwIfAborted()
    try { return reserveSession(db, dir, cwd, id) } catch (error) {
      if (!transient(error)) throw error
      if (wait > lastDelay) throw Error('原会话仍被占用或暂不可读，未投递。请核对写入者和文件后继续。')
      db.prepare("UPDATE runs SET lastActivity='会话占用或暂不可读，稍后重试恢复（未投递）' WHERE id=?").run(id)
      await delay(wait, undefined, { signal })
      db.prepare('UPDATE runs SET lastActivity=NULL WHERE id=?').run(id)
    }
  }
}

function reserveSession(db: DatabaseSync, dir: string, cwd: string, id: string) {
  const folder = join(dir, 'sessions')
  // The service owns writer.sqlite exclusively. Check and register synchronously,
  // before SDK setup can yield or write anything; ending the Run releases it.
  function reserve(manager: SessionManager, mode: NonNullable<Run['sessionMode']> | null) {
    db.prepare('UPDATE runs SET sessionId=?, file=? WHERE id=?').run(manager.getSessionId(), manager.getSessionFile()!, id)
    return { manager, mode }
  }
  function rebuild(reason: string) {
    db.prepare("UPDATE runs SET recovery=coalesce(recovery || '。','') || ? WHERE id=?").run(
      `${reason}。已按工作要求、黑板和所选成果重建，原私有过程无法恢复。请核对新结果。`, id)
    return reserve(SessionManager.create(cwd, folder), 'rebuild')
  }
  const source = db.prepare(`SELECT r.sessionFrom, r.retryOf, s.status, s.contextLost, s.id, s.file, s.sessionId, s.sessionLeaf,
      s.ownerChangeId IS r.ownerChangeId AS samePeriod, s.ownerChangeId, s.promptDeliveryState, s.id=r.sourceRunId AS selected
    FROM runs r LEFT JOIN runs s ON s.id=r.sessionFrom AND s.taskId=r.taskId
      AND s.agentId=r.agentId
      AND s.access IS r.access AND s.cwd IS r.cwd AND s.parentRunId IS r.parentRunId
      AND (r.cwd IS NULL OR EXISTS (SELECT 1 FROM run_resources a JOIN run_resources b
        ON a.resourceId=b.resourceId AND a.revision=b.revision WHERE a.runId=r.id AND b.runId=s.id))
      AND (r.parentRunId IS NULL OR (s.id=r.resumedFrom AND s.assignment=r.assignment AND s.transferId=r.transferId))
    WHERE r.id=?`).get(id)!
  if (!source.id) return reserve(SessionManager.create(cwd, folder), source.sessionFrom ? 'separate' : null)
  if (!source.samePeriod) {
    if (source.ownerChangeId === null && (!source.promptDeliveryState || !source.sessionLeaf)) {
      return rebuild('旧执行未记录可靠的负责人交接批次，无法核实历史会话位置')
    }
    return reserve(SessionManager.create(cwd, folder), 'separate')
  }
  if (source.contextLost) return rebuild('原上下文溢出，无法靠压缩继续')
  const recovering = source.retryOf && source.status !== 'succeeded'
  if (!source.sessionLeaf) return rebuild('旧执行未记录可靠会话位置')
  const busy = db.prepare("SELECT 1 FROM runs WHERE status='running' AND sessionId=?").get(source.sessionId)
  // A completed delivery can fork at its immutable marker. In-flight recovery
  // cannot assume that the writer has finished persisting its last result.
  if (busy && source.retryOf) throw Object.assign(Error('原会话仍有写入者'), { code: 'EBUSY' })
  const file = String(source.file)
  const checked = readSession(file, source.sessionId, cwd)
  if (typeof checked === 'string') return rebuild(checked)
  const leaf = String(source.sessionLeaf)
  const abandoned = db.prepare("SELECT 1 FROM runs WHERE status='interrupted' AND sessionId=?").get(source.sessionId)
  const manager = abandoned || busy ? copySession(cwd, folder, file, checked) : SessionManager.open(file, folder)
  const end = manager.getEntry(leaf)
  const branch = manager.getBranch(leaf)
  // A stopped or failed snapshot can have a recorded prompt but no success marker.
  const staged = source.selected && source.promptDeliveryState === 'received' &&
    (source.status === 'stopped' || source.status === 'failed')
  const verified = recovering || staged ? receivedAttempt(branch, String(source.id)) :
    end?.type === 'custom' && end.customType === 'switchboard.run' && end.data === source.id
  if (!verified || !branch.some(e => e.type === 'message' && e.message.role === 'user')) {
    return rebuild('无法核实原会话或执行结束位置')
  }
  if (manager.getLeafId() !== leaf) manager.createBranchedSession(leaf)
  return reserve(manager, manager.getSessionId() === source.sessionId ? 'resume' : 'fork')
}
