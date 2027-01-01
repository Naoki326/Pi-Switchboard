import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { dirname, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Choice } from './choices.ts'
import { directDelegation } from './run-validity.ts'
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
        // Pi keeps the compaction itself when no earlier entry is retained.
        if ((entry.firstKeptEntryId !== entry.id && !seen.has(entry.firstKeptEntryId)) || !entry.summary) return '原会话压缩记录损坏'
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

export function installSessionHandoffs(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS session_handoffs (
    kind TEXT NOT NULL, owner TEXT NOT NULL, sessionId TEXT NOT NULL, file TEXT NOT NULL,
    scope TEXT NOT NULL, receipt TEXT, PRIMARY KEY(kind,owner)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS session_pending ON session_handoffs(file) WHERE receipt IS NULL`)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('session_handoffs') WHERE name='methodConfigRefused'").get()) {
    db.exec('ALTER TABLE session_handoffs ADD COLUMN methodConfigRefused INTEGER')
  }
}

// Only the normal failure transaction can persist this observation. It never releases the writer.
export class MethodConfigRefusal extends Error {
  readonly claim: { runId: string; sessionId: string; file: string; scope: string }
  constructor(claim: MethodConfigRefusal['claim'], message = '回环模型不可用') {
    super(message)
    this.claim = claim
  }
  record(db: DatabaseSync, id: string) {
    if (this.claim.runId !== id) return
    db.prepare(`UPDATE session_handoffs SET methodConfigRefused=1
      WHERE kind='run' AND owner=:runId AND sessionId=:sessionId AND file=:file AND scope=:scope AND receipt IS NULL
        AND EXISTS (SELECT 1 FROM runs WHERE id=:runId AND sessionId=:sessionId AND file=:file AND status='failed'
          AND revokedAt IS NULL AND promptDeliveryState='unsent' AND sessionLeaf IS NULL)`).run(this.claim)
  }
}

export function sessionWriter(db: DatabaseSync, kind: Owner['kind'], id: string, file: string) {
  const rows = db.prepare(`SELECT 'run' AS kind, id, status, sessionId, file FROM runs
      WHERE (sessionId=? OR file=?) AND status IN ('running','interrupted')
    UNION ALL SELECT 'mail', id, status, sessionId, sessionFile FROM mail
      WHERE (sessionId=? OR sessionFile=?) AND status IN ('running','interrupted')`).all(id, file, id, file)
  if (rows.length > 1 || rows.some(row => row.status === 'interrupted' || row.kind !== kind || row.sessionId !== id || row.file !== file)) {
    return 'unknown'
  }
  const pending = db.prepare('SELECT kind,owner FROM session_handoffs WHERE file=? AND receipt IS NULL').get(file)
  if (pending && (pending.kind !== rows[0]?.kind || pending.owner !== String(rows[0]?.id))) return 'unknown'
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
    if (!busy && path.length === byId.size) {
      const manager = SessionManager.open(file, folder)
      if (manager.getSessionId() !== id || manager.getLeafId() !== leaf || !isDeepStrictEqual(manager.getEntries(), path)) {
        throw Error('原会话在选枝期间已变更')
      }
      return manager
    }
    const copy = SessionManager.create(cwd, folder)
    const header = { ...copy.getHeader(), parentSession: file }
    const target = copy.getSessionFile()!
    writeFileSync(target, jsonl([header, ...path]), { flag: 'wx', mode: 0o600 })
    return SessionManager.open(target, folder)
  }
  return { path, open }
}

export type SessionPin = { environment: string; method: string }
type Owner = { kind: 'mail'; id: number } | { kind: 'run'; id: string }
type Peer = {
  entries(): Promise<{ entries: SessionEntry[]; leafId: string | null }>
  close(): Promise<void>
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const jsonl = (entries: unknown[]) => entries.map(entry => JSON.stringify(entry) + '\n').join('')

// Only the business database can attest to the dispatch and its current term.
function binding(db: DatabaseSync, owner: Owner, pin: SessionPin, phase: 'issue' | 'resume' | 'reclaim' = 'issue') {
  if (!pin.environment?.trim() || !pin.method?.trim()) throw Error('未核实方法和环境修订')
  const row = owner.kind === 'run' ? db.prepare(`SELECT agentId,taskId,ownerChangeId,role,provider,model,choice,
    cwd,access,parentRunId,sessionFrom AS anchor,sessionId,file,
    (SELECT resourceId FROM run_resources WHERE runId=r.id) AS resourceId,
    (SELECT revision FROM run_resources WHERE runId=r.id) AS resourceRevision,
    ownerChangeId IS NOT (SELECT max(id) FROM team_changes WHERE taskId=r.taskId AND kind='transfer') AS transferred
    FROM runs r WHERE id=? AND status='running'`).get(owner.id) :
    db.prepare(`SELECT agentId,taskId,runId,fromId,role,provider,model,choice,codexFast,replyTo AS anchor,sessionId,sessionFile AS file,
      (SELECT max(id) FROM team_changes WHERE taskId=m.taskId AND kind='transfer') AS ownerChangeId
      FROM mail m WHERE id=? AND status='running'`).get(owner.id)
  if (!row) throw Error('本次会话已停止或负责人任期已变更')
  const { sessionId, file, anchor, choice, transferred, ...scope } = row
  if (transferred) {
    // A queued direct dispatch can start empty. Only an already issued opinion may return.
    const independent = phase !== 'resume' && db.prepare(`SELECT 1 FROM runs r WHERE r.id=? AND (
      (${directDelegation} AND r.promptDeliveryState=?) OR
      (?='reclaim' AND r.revokedAt IS NULL AND r.transferId IS NULL AND r.parentRunId IS NULL AND EXISTS (
        SELECT 1 FROM team_changes c WHERE c.id=r.ownerChangeId AND c.taskId=r.taskId AND c.kind='transfer'
          AND c.agentId=json_extract(r.feedback,'$.ownerAgentId') AND r.agentId<>c.agentId)))`)
      .get(owner.id, phase === 'issue' ? 'unsent' : 'received', phase)
    if (!independent) throw Error('负责人任期已变更')
  }
  // Check the full choice during handoff. Only the preset label and Pi's per-turn controls may change between turns.
  const preset: Choice | undefined = choice == null ? undefined : JSON.parse(String(choice))
  const { compaction, thinking, ...options } = preset?.options ?? {}
  return { sessionId, file, anchor, choice, scope: digest([pin.environment, pin.method, scope, options]) }
}

export function compatibleSession(db: DatabaseSync, owner: Owner, source: string | number, file: string,
  id: string, branch: SessionEntry[], pin?: SessionPin) {
  const prior = db.prepare(`SELECT scope,receipt FROM session_handoffs WHERE kind=? AND owner=? AND file=? AND sessionId=?`)
    .get(owner.kind, String(source), file, id)
  if (!pin) return !prior
  return prior?.receipt === digest(branch) && prior.scope === binding(db, owner, pin).scope
}

function verifyDispatch(owner: Owner, added: SessionEntry[]) {
  let started = false
  let finished = false
  let input = false
  for (const entry of added) {
    if (entry.type === 'message' && entry.message.role === 'user') {
      if (!started || finished) throw Error('用户输入不在本次派发内')
      input = true
    }
    if (entry.type !== 'custom') continue
    if (entry.customType === 'switchboard.attempt' || entry.customType === 'switchboard.mail.begin') {
      const id = entry.customType === 'switchboard.attempt' ? (entry.data as { id: string }).id : entry.data
      if (started || id !== owner.id || (entry.customType === 'switchboard.attempt') !== (owner.kind === 'run')) {
        throw Error('会话开始标记不属于本次派发')
      }
      started = true
    }
    if (entry.customType === 'switchboard.run' || entry.customType === 'switchboard.mail') {
      if (!input || finished || entry.data !== owner.id || (entry.customType === 'switchboard.run') !== (owner.kind === 'run')) {
        throw Error('会话结束标记不属于本次派发')
      }
      finished = true
    }
  }
  if (!input) throw Error('未收到本次派发的用户输入')
}

export function sessionHandoff(db: DatabaseSync, owner: Owner, manager: SessionManager, pin?: SessionPin) {
  const file = manager.getSessionFile()!
  const header = manager.getHeader()!
  const current = pin && binding(db, owner, pin)
  if (current) db.prepare(`INSERT INTO session_handoffs(kind,owner,sessionId,file,scope) VALUES(?,?,?,?,?)`)
    .run(owner.kind, String(owner.id), header.id, file, current.scope)
  // Keep all handles exposed to the host detached from the on-disk writer,
  // including the receipt a previous caller may retain after a later dispatch.
  function snapshot(source: SessionManager) {
    return SessionManager.inMemory(source.getCwd(), undefined, structuredClone([source.getHeader()!, ...source.getBranch()]))
  }
  let issued = false
  function handoff(check: () => void) {
    if (!pin || !current || issued) throw Error('会话未绑定或已移交')
    issued = true
    const folder = dirname(file)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const prefix = structuredClone(manager.getBranch())
    const original = jsonl([header, ...prefix])
    function verify(phase: 'issue' | 'resume' | 'reclaim') {
      check()
      const claim = db.prepare(`SELECT scope FROM session_handoffs WHERE kind=? AND owner=? AND sessionId=? AND file=? AND receipt IS NULL`)
        .get(owner.kind, String(owner.id), header.id, file)
      if (!pin || !current || claim?.scope !== current.scope || !isDeepStrictEqual(binding(db, owner, pin, phase), current) ||
          sessionWriter(db, owner.kind, header.id, file) !== 'busy') {
        throw Error('会话写入者或任期已变更')
      }
      if (!lstatSync(folder).isDirectory()) throw Error('原会话目录已变更')
      const stat = lstatSync(file, { throwIfNoEntry: false })
      if (prefix.length ? !stat?.isFile() || stat.nlink !== 1 || readFileSync(file, 'utf8') !== original : stat) {
        throw Error('原会话已被其他写入者修改')
      }
    }
    verify(prefix.length ? 'resume' : 'issue')
    const session = jsonl([{ type: 'session', id: header.id, version: header.version, timestamp: header.timestamp, cwd: '.' }, ...prefix])
    let taken = false
    async function reclaim(peer: Peer) {
      if (taken) throw Error('会话回收已结束')
      taken = true
      let receipt
      try { receipt = await peer.entries() } finally { await peer.close() }
      const { entries, leafId } = receipt
      if (!Array.isArray(entries) || !leafId || entries.at(-1)?.id !== leafId || entries.length <= prefix.length ||
          !isDeepStrictEqual(entries.slice(0, prefix.length), prefix) || invalidEntries(entries) ||
          entries.some((entry, i) => entry.parentId !== (entries[i - 1]?.id ?? null))) throw Error('原生会话回执与移交分支不符')
      const added = entries.slice(prefix.length)
      verifyDispatch(owner, added)
      verify('reclaim')
      writeFileSync(file, jsonl(prefix.length ? added : [header, ...added]), { flag: prefix.length ? 'a' : 'wx', mode: 0o600 })
      const restored = SessionManager.open(file, dirname(file))
      if (!isDeepStrictEqual(restored.getBranch(), entries)) throw Error('原生会话写回核对失败')
      const saved = db.prepare('UPDATE session_handoffs SET receipt=? WHERE kind=? AND owner=? AND receipt IS NULL')
        .run(digest(entries), owner.kind, String(owner.id))
      if (!saved.changes) throw Error('会话写入者已变更')
      return snapshot(restored)
    }
    const missingMethodConfig = owner.kind === 'run' ? (message?: string) => {
      verify(prefix.length ? 'resume' : 'issue')
      return new MethodConfigRefusal({ runId: owner.id, sessionId: header.id, file, scope: current.scope }, message)
    } : undefined
    return { session, reclaim, missingMethodConfig, verifyWriter: () => verify(prefix.length ? 'resume' : 'issue') }
  }
  return { manager: pin ? snapshot(manager) : manager, handoff }
}
