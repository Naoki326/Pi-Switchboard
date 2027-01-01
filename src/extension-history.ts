import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { SessionEntry, SessionManager } from '@earendil-works/pi-coding-agent'
import { readSession } from './run-session.ts'

export function mailBranch(db: DatabaseSync, id: number) {
  const branch = db.prepare(`WITH RECURSIVE branch AS (
    SELECT id,agentId,replyTo,sessionId,sessionLeaf,question,status FROM mail WHERE id=? AND taskId IS NULL AND runId IS NULL AND fromId IS NULL
    UNION ALL SELECT m.id,m.agentId,m.replyTo,m.sessionId,m.sessionLeaf,m.question,m.status FROM mail m JOIN branch b ON m.id=b.replyTo
  ) SELECT * FROM branch ORDER BY id`).all(id)
  if (!branch.length || branch[0].replyTo !== null) throw Error('请选择独立对话')
  return branch
}

type History = { id: string; entry: Extract<SessionEntry, { type: 'message' | 'custom' }> }[]

// Copy finalized messages, never open a second writable Session or follow a later
// branch of a reused file. Each letter owns only the entries between two mail markers.
export function commandHistory(db: DatabaseSync, dir: string, taskId?: number, agentId?: number | null, branch?: ReturnType<typeof mailBranch>) {
  const messages: History = []
  function copy(sessionId: unknown, entries: SessionEntry[], question?: string) {
    let cursor = 0
    for (const entry of entries) {
      if (entry.type === 'custom' && entry.customType === 'switchboard.extensions') {
        // The preceding entries came from this very command scope; bind restores them once.
        const count = Number(entry.data) - cursor
        if (count > 0) messages.splice(messages.length - count, count)
        cursor = Number(entry.data)
      } else if (entry.type === 'message' || entry.type === 'custom') {
        if (entry.type === 'message' && entry.message.role === 'user' && question !== undefined) {
          entry.message = { ...entry.message, content: question }
          question = undefined
        }
        messages.push({ id: `${sessionId}:${entry.id}`, entry })
      }
    }
  }
  if (taskId) {
    const run = db.prepare(`SELECT file,sessionId,cwd,sessionLeaf FROM runs WHERE taskId=? AND agentId IS ?
      AND status='succeeded' AND sessionLeaf IS NOT NULL ORDER BY endedAt DESC, rowid DESC LIMIT 1`).get(taskId, agentId ?? null)
    if (!run) return messages
    const entries = readSession(String(run.file), run.sessionId, String(run.cwd ?? dir))
    if (typeof entries === 'string') throw Error(entries)
    const byId = new Map(entries.map(e => [e.id, e]))
    const path = []
    for (let e = byId.get(String(run.sessionLeaf)); e; e = e.parentId ? byId.get(e.parentId) : undefined) path.push(e)
    copy(run.sessionId, path.reverse())
  } else if (branch?.some(m => m.sessionId && m.status === 'succeeded')) {
    const folder = join(dir, 'sessions')
    const files = readdirSync(folder)
    const loaded = new Map<string, Map<string, SessionEntry>>()
    for (const mail of branch) {
      if (!mail.sessionId || mail.status !== 'succeeded') continue
      const file = files.find(name => name.endsWith(`_${mail.sessionId}.jsonl`))
      if (!file) throw Error('原会话缺失')
      const key = String(mail.sessionId)
      let entries = loaded.get(key)
      if (!entries) {
        const log = readSession(join(folder, file), key, dir)
        if (typeof log === 'string') throw Error(log)
        entries = new Map(log.map(e => [e.id, e]))
        loaded.set(key, entries)
      }
      if (!mail.sessionLeaf) {
        copy(key, [...entries.values()], String(mail.question))
        continue
      }
      const marker = entries.get(String(mail.sessionLeaf))
      if (marker?.type !== 'custom' || marker.customType !== 'switchboard.mail' || marker.data !== mail.id) throw Error('原回信位置不可用')
      const turn = []
      for (let e = entries.get(String(marker.parentId)); e; e = entries.get(String(e.parentId))) {
        if (e.type === 'custom' && (e.customType === 'switchboard.mail' || e.customType === 'switchboard.mail.begin')) break
        turn.push(e)
      }
      copy(key, turn.reverse(), String(mail.question))
    }
  }
  return messages
}

export function appendHistory(manager: SessionManager, history: History, offset: number) {
  for (const { entry } of history.slice(offset)) {
    if (entry.type === 'custom') {
      if (!entry.customType.startsWith('switchboard.')) manager.appendCustomEntry(entry.customType, entry.data)
      continue
    }
    const { message } = entry
    if (message.role !== 'branchSummary' && message.role !== 'compactionSummary') manager.appendMessage(message)
  }
}
