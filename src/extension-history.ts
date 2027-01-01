import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import { readSession, selectSession, sessionWriter } from './native-session.ts'

export function mailBranch(db: DatabaseSync, id: number) {
  const branch = db.prepare(`WITH RECURSIVE branch AS (
    SELECT id,agentId,replyTo,sessionId,sessionFile,sessionLeaf,question,status FROM mail WHERE id=? AND taskId IS NULL AND runId IS NULL AND fromId IS NULL
    UNION ALL SELECT m.id,m.agentId,m.replyTo,m.sessionId,m.sessionFile,m.sessionLeaf,m.question,m.status FROM mail m JOIN branch b ON m.id=b.replyTo
    WHERE m.id<b.id AND m.agentId=b.agentId AND m.taskId IS NULL AND m.runId IS NULL AND m.fromId IS NULL
  ) SELECT * FROM branch ORDER BY id`).all(id)
  if (!branch.length || branch[0].replyTo !== null) throw Error('请选择独立对话')
  return branch
}

type History = { id: string; entry: Extract<SessionEntry, { type: 'message' | 'custom' }> }[]

// Copy finalized messages, never open a second writable Session or follow a later
// branch of a reused file. Each letter owns only the entries between two mail markers.
export function commandHistory(db: DatabaseSync, dir: string, taskId?: number, agentId?: number | null, branch?: ReturnType<typeof mailBranch>, runId?: string) {
  const messages: History = []
  function copy(sessionId: unknown, entries: SessionEntry[], question?: string) {
    let cursor = 0
    for (const entry of entries) {
      if (entry.type === 'custom' && entry.customType === 'switchboard.extensions') {
        // Older SDK sessions copied these entries from the command scope. It still supplies them.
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
  // Only a reply to a live question selects a Run for that panel. Never infer the latest Run.
  if (taskId && agentId && runId) {
    const run = db.prepare(`SELECT r.sessionId,r.file,r.cwd,r.sessionLeaf,h.receipt FROM runs r
      JOIN session_handoffs h ON h.kind='run' AND h.owner=r.id AND h.file=r.file AND h.sessionId=r.sessionId
      WHERE r.id=? AND r.taskId=? AND r.agentId=? AND r.status='succeeded'`).get(runId, taskId, agentId)
    if (!run?.receipt || !run.sessionLeaf) return []
    const id = String(run.sessionId), file = String(run.file)
    if (sessionWriter(db, 'run', id, file) === 'unknown') return []
    const selected = selectSession(dir, String(run.cwd ?? dir), file, id, String(run.sessionLeaf), true)
    if (typeof selected === 'string' || createHash('sha256').update(JSON.stringify(selected.path)).digest('hex') !== run.receipt) return []
    const end = selected.path.at(-1)
    const begin = selected.path.findLastIndex(e => e.type === 'custom' && e.customType === 'switchboard.attempt' && (e.data as { id: string }).id === runId)
    if (begin >= 0 && end?.type === 'custom' && end.customType === 'switchboard.run' && end.data === runId)
      copy(id, selected.path.slice(begin + 1, -1).filter(e => e.type === 'message'))
  }
  if (!taskId && branch && branch.every(m => m.agentId === agentId)) {
    const loaded = new Map<string, Map<string, SessionEntry>>()
    for (const mail of branch) {
      if (!mail.sessionId || !mail.sessionFile || !mail.sessionLeaf || mail.status !== 'succeeded') continue
      const key = String(mail.sessionId)
      const file = String(mail.sessionFile)
      const origin = JSON.stringify([file, key])
      let entries = loaded.get(origin)
      if (!entries) {
        if (sessionWriter(db, 'mail', key, file) === 'unknown') continue
        const log = readSession(dir, file, key, dir)
        if (typeof log === 'string') throw Error(log)
        entries = new Map(log.map(e => [e.id, e]))
        loaded.set(origin, entries)
      }
      const marker = entries.get(String(mail.sessionLeaf))
      if (marker?.type !== 'custom' || marker.customType !== 'switchboard.mail' || marker.data !== mail.id) throw Error('原回信位置不可用')
      const turn = []
      for (let e = marker.parentId && entries.get(marker.parentId); e; e = e.parentId && entries.get(e.parentId)) {
        if (e.type === 'custom' && e.customType === 'switchboard.mail') break
        if (e.type === 'custom' && e.customType === 'switchboard.mail.begin') {
          if (e.data === mail.id) copy(key, turn.reverse(), String(mail.question))
          break
        }
        turn.push(e)
      }
    }
  }
  return messages
}
