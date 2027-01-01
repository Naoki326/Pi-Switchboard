import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

// The limit belongs to the work, not a tool-call id, a session or a prompt.
// No failure path releases a reservation, including a crash before dispatch.
export function installSingleImages(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS single_images(
    taskId INTEGER PRIMARY KEY REFERENCES tasks(id), agentId INTEGER NOT NULL, projectId INTEGER NOT NULL,
    request TEXT NOT NULL, runId TEXT UNIQUE, expires INTEGER, claimed INTEGER, digest TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS internal_images(
    runId TEXT PRIMARY KEY REFERENCES runs, request TEXT NOT NULL, expires INTEGER NOT NULL, claimed INTEGER, digest TEXT
  ) STRICT`)
}
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const hash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export function singleImage(db: DatabaseSync, taskId: number, projectId: unknown, agentId: unknown, value: unknown) {
  const { prompt, references } = (value ?? {}) as Record<string, unknown>
  if (typeof agentId !== 'number' || !Number.isSafeInteger(agentId) || agentId <= 0 ||
      typeof projectId !== 'number' || !Number.isSafeInteger(projectId) || projectId <= 0 ||
      !hash(prompt) || !Array.isArray(references) || references.length > 5 || !references.every(hash) ||
      Object.keys(value as object).length !== 2) throw Error('单图工作需指定项目、成员及完整的提示与参考图摘要')
  db.prepare('INSERT INTO single_images(taskId,agentId,projectId,request) VALUES (?,?,?,?)')
    .run(taskId, agentId, projectId, JSON.stringify({ prompt, references }))
}
export function bindImage(db: DatabaseSync, taskId: number, runId: string) {
  if (!db.prepare('SELECT 1 FROM single_images WHERE taskId=?').get(taskId)) return
  const result = db.prepare(`UPDATE single_images SET runId=?, expires=? WHERE taskId=? AND runId IS NULL
    AND EXISTS(SELECT 1 FROM runs r JOIN run_sources p ON p.runId=r.id WHERE r.id=? AND r.taskId=single_images.taskId
      AND p.id=single_images.projectId AND r.agentId=single_images.agentId AND r.access='develop' AND r.transferId IS NULL
      AND r.parentRunId IS NULL AND r.sourceRunId IS NULL AND r.consultants='[]' AND r.autonomous=0)`).run(runId, Date.now()+300_000, taskId, runId)
  if (!result.changes) throw Error('单图工作仅允许指定成员独立执行一次，不能重派或接续')
}
export function imageTicket(db: DatabaseSync, runId: string) {
  const internal = db.prepare('SELECT expires, request FROM internal_images WHERE runId=?').get(runId)
  const table = internal ? 'internal_images' : 'single_images'
  const row = internal ?? db.prepare('SELECT expires, request FROM single_images WHERE runId=?').get(runId)
  if (!row) return
  const expires = Number(row.expires)
  return {
    fromPacket: !!internal,
    expires,
    claim(prompt: string, references: Buffer[], transparent: boolean) {
      const request = JSON.stringify({ prompt: sha(prompt), references: references.map(sha) })
      if (transparent || request !== row.request) throw Error('单图请求与工作指定内容不同')
      const now = Date.now()
      if (!db.prepare(`UPDATE ${table} SET claimed=? WHERE runId=? AND claimed IS NULL AND expires>?
        AND EXISTS(SELECT 1 FROM runs WHERE id=? AND status='running')`).run(now, runId, now, runId).changes)
        throw Error('单图已调用或已停止，禁止重发')
    },
    received(bytes: Buffer) {
      if (!db.prepare(`UPDATE ${table} SET digest=? WHERE runId=? AND claimed IS NOT NULL AND digest IS NULL AND expires>?`)
          .run(sha(bytes), runId, Date.now()).changes) throw Error('单图回执无效或已超时')
    },
  }
}
export type ImageTicket = NonNullable<ReturnType<typeof imageTicket>>
