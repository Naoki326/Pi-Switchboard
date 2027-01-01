import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { CURRENT_SESSION_VERSION, SessionManager, type SessionEntry } from '@earendil-works/pi-coding-agent'

// Pi skips malformed lines, migrates old files in place and follows parentId
// without a cycle guard. Validate the append-only log before opening it.
function invalidEntries(entries: SessionEntry[]) {
  const seen = new Set<string>()
  for (const entry of entries) {
    if (typeof entry.id !== 'string' || !entry.id || seen.has(entry.id) ||
        (entry.parentId !== null && !seen.has(entry.parentId))) return '原会话断链或循环'
    switch (entry.type) {
      case 'message': {
        const { role, content } = entry.message as { role: string; content: string | { type: string }[] }
        if (!role || (typeof content !== 'string' && !Array.isArray(content)) ||
            (role === 'assistant' && !Array.isArray(content)) ||
            (Array.isArray(content) && content.some(part => !part?.type))) return '原会话消息损坏'
        break
      }
      case 'custom': {
        if (!entry.customType) return '原会话标记损坏'
        const data = entry.data as { changes?: unknown; hash?: unknown } | undefined
        if (['switchboard.context', 'switchboard.attempt'].includes(entry.customType) &&
            (!data?.changes || !data.hash)) return '原会话同步记录损坏'
        break
      }
      case 'compaction':
        if (!seen.has(entry.firstKeptEntryId) || !entry.summary) return '原会话压缩记录损坏'
        break
      case 'label': case 'context_edit':
        if (!seen.has(entry.targetId)) return '原会话引用损坏'
        break
      case 'model_change': case 'thinking_level_change': case 'session_info': case 'usage':
      case 'branch_summary': case 'custom_message': break
      default: return '原会话条目未知'
    }
    seen.add(entry.id)
  }
}

export function readSession(dir: string, file: string, id: unknown, cwd: string): string | SessionEntry[] {
  const folder = join(dir, 'sessions')
  if (typeof id !== 'string' || !id || dirname(resolve(file)) !== resolve(folder) || !file.endsWith(`_${id}.jsonl`)) {
    return '原会话标识或目录不匹配'
  }
  let raw: string
  try {
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.nlink !== 1 || lstatSync(folder).isSymbolicLink()) return '原会话文件不独立'
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '原会话缺失'
    throw error
  }
  if (!raw.trim()) return '原会话为空'
  if (!raw.endsWith('\n')) return '原会话末行不完整'
  try {
    const [header, ...entries] = raw.trimEnd().split('\n').map(line => JSON.parse(line))
    if (header.type !== 'session' || header.version !== CURRENT_SESSION_VERSION || header.id !== id || header.cwd !== cwd) return '原会话标识或目录不匹配'
    return invalidEntries(entries) ?? entries
  } catch { return '原会话 JSONL 损坏' }
}

export function sessionWriter(db: DatabaseSync, id: string, file: string) {
  const rows = db.prepare(`SELECT status FROM runs WHERE (sessionId=? OR file=?) AND status IN ('running','interrupted')
    UNION ALL SELECT status FROM mail WHERE (sessionId=? OR sessionFile=?) AND status IN ('running','interrupted')`).all(id, file, id, file)
  if (rows.some(row => row.status === 'interrupted')) return 'unknown'
  return rows.length ? 'busy' : 'free'
}

// Pi's createBranchedSession resolves labels over the full file, including
// labels added on another branch. Transfer only entries on the selected path.
export function selectSession(dir: string, cwd: string, file: string, id: string, leaf: string, busy: boolean) {
  const entries = readSession(dir, file, id, cwd)
  if (typeof entries === 'string') return entries
  const byId = new Map(entries.map(e => [e.id, e]))
  const path: SessionEntry[] = []
  for (let e = byId.get(leaf); e; e = e.parentId ? byId.get(e.parentId) : undefined) path.push(e)
  path.reverse()
  if (!path.length || invalidEntries(path)) return '原会话分支位置或引用不完整'
  const folder = join(dir, 'sessions')
  function open() {
    if (!busy && path.length === byId.size) return SessionManager.open(file, folder)
    const copy = SessionManager.create(cwd, folder)
    const header = { ...copy.getHeader(), parentSession: file }
    const target = copy.getSessionFile()!
    writeFileSync(target, [header, ...path].map(row => JSON.stringify(row)).join('\n') + '\n', { flag: 'wx', mode: 0o600 })
    return SessionManager.open(target, folder)
  }
  return { path, open }
}
