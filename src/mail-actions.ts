import type { DatabaseSync } from 'node:sqlite'
import type { ExternalAction } from './run-actions.ts'
import type { Mail } from './mail.ts'

export function installMailActions(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS mail_actions (
    id INTEGER PRIMARY KEY, topicId INTEGER NOT NULL REFERENCES mail, requestMailId INTEGER NOT NULL REFERENCES mail,
    fingerprint TEXT NOT NULL, external TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0,
    UNIQUE(topicId, requestMailId, fingerprint)
  ) STRICT`)
}

export function mailActions(db: DatabaseSync, topicId: number, mailId: number, branch: Mail[]) {
  // A continuation retries the interrupted request. A reply to a successful
  // letter can intentionally repeat an unnumbered operation.
  let requestMailId = mailId
  for (const prior of branch) {
    if (prior.status === 'succeeded') break
    requestMailId = prior.id
  }
  const pending = new Map<number, ExternalAction>()
  if (requestMailId !== mailId) {
    const rows = db.prepare('SELECT id,external FROM mail_actions WHERE topicId=? AND requestMailId=? AND completed=0')
    for (const row of rows.all(topicId, requestMailId)) pending.set(Number(row.id), JSON.parse(String(row.external)))
  }
  let conflict: string | undefined

  function complete(id: number) {
    db.prepare('UPDATE mail_actions SET completed=1 WHERE id=?').run(id)
    pending.delete(id)
  }

  function reserveExternal(key: string, action: ExternalAction & { effect: string }) {
    const prior = db.prepare(`SELECT * FROM mail_actions WHERE topicId=:topicId
      AND (completed=0 OR requestMailId=:requestMailId OR :operationId IS NOT NULL)
      AND json_extract(external,'$.server')=:server AND json_extract(external,'$.tool')=:tool
      AND (fingerprint=:key OR json_extract(external,'$.effect')=:effect OR
        (completed=0 AND (:field IS NULL OR json_extract(external,'$.field') IS NOT :field)))
      ORDER BY completed, fingerprint=:key DESC LIMIT 1`)
      .get({ topicId, requestMailId, key, server: action.server, tool: action.tool, effect: action.effect,
        operationId: action.operationId ?? null, field: action.field ?? null })
    if (prior) {
      const original: ExternalAction = JSON.parse(String(prior.external))
      if (original.connection !== action.connection || original.field !== action.field) {
        conflict = '服务连接或操作号约定已变化，原回执不能用于本次操作，待核对。'
      } else if (original.effect !== action.effect) {
        conflict = '无法确认本次输入与原操作的关系，待核对。'
      }
      if (conflict) throw Error(conflict)
      if (!prior.completed) pending.set(Number(prior.id), original)
      return null
    }
    const row = db.prepare('INSERT INTO mail_actions(topicId,requestMailId,fingerprint,external) VALUES (?,?,?,?)')
      .run(topicId, requestMailId, key, JSON.stringify(action))
    const id = Number(row.lastInsertRowid)
    pending.set(id, action)
    return () => complete(id)
  }

  async function reconcile(lookup: (action: ExternalAction) => Promise<unknown>) {
    if (conflict) throw Error(conflict)
    for (const [id, action] of pending) {
      const state = await lookup(action).catch(() => 'unknown')
      if (state !== 'completed') {
        const reason = state === 'running' ? '仍在运行' : state === 'failed' ? '提供方报告失败，外部影响未明' : '结果未知'
        throw Error(`私聊外部动作${reason}，待核对。请查原操作记录，未重复执行。`)
      }
      complete(id)
    }
  }
  return { reserveExternal, reconcile }
}
