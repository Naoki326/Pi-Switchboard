import type { DatabaseSync } from 'node:sqlite'
import { outbound } from './outbound.ts'
import { Turns } from './turns.ts'

export type Investment = {
  account: string
  reason: string
  urgency: 'interactive' | 'unblock' | 'commitment' | 'background'
  deferUntil?: string
}

export function installInvestments(db: DatabaseSync, burst?: number) {
  db.exec(`CREATE TABLE IF NOT EXISTS investments (
    taskId INTEGER UNIQUE REFERENCES tasks, runId TEXT UNIQUE REFERENCES runs, mailId INTEGER UNIQUE REFERENCES mail,
    data TEXT NOT NULL CHECK(json_valid(data)),
    CHECK((taskId IS NOT NULL)+(runId IS NOT NULL)+(mailId IS NOT NULL)=1)
  ) STRICT`)
  const sources = new Map<string, Turns>()
  outbound(db).choose = (source, waiting) => {
    const turns = sources.get(source) ?? new Turns(burst)
    sources.set(source, turns)
    return turns.take(waiting.map(({ owner, attemptId }) => {
      const { kind, id } = owner
      const investment = kind === 'mail' || kind === 'run' ? readInvestment(db, kind, id) : undefined
      return { attemptId, ...investment ?? { account: kind, urgency: 'commitment' as const } }
    })).attemptId
  }
}

export function modelQueued(db: DatabaseSync, kind: 'mail' | 'run', id: string | number) {
  return !!db.prepare("SELECT 1 FROM outbound_attempts WHERE kind=? AND owner=? AND state='waiting' LIMIT 1").get(kind, String(id))
}

export function readInvestment(db: DatabaseSync, kind: 'task' | 'run' | 'mail', id: string | number): Investment | undefined {
  const row = db.prepare(`SELECT data FROM investments WHERE ${kind}Id=?`).get(id)
  return row && JSON.parse(String(row.data))
}

function validate(input: Investment) {
  if (!input || typeof input.account !== 'string' || !input.account.trim() || input.account.length > 160 ||
      typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 1000 ||
      !['unblock', 'commitment', 'background'].includes(input.urgency) ||
      (input.deferUntil !== undefined && (typeof input.deferUntil !== 'string' || !Number.isFinite(Date.parse(input.deferUntil)))) ||
      Object.keys(input).some(k => !['account', 'reason', 'urgency', 'deferUntil'].includes(k))) throw Error('请核对投入归属、理由、紧迫性和可推迟时机')
  return { ...input, account: input.account.trim() }
}

export function investTask(db: DatabaseSync, id: number, input?: Investment, sourceId?: number) {
  const task = db.prepare('SELECT projectId,priority,parentTaskId FROM tasks WHERE id=?').get(id)!
  const parent = sourceId ?? Number(task.parentTaskId)
  const investment: Investment = input !== undefined ? validate(input) : parent ? taskInvestment(db, parent) : {
    account: task.projectId ? `project:${task.projectId}` : `task:${id}`,
    reason: `工作 #${id} · ${task.priority}优先级`,
    urgency: task.priority === '高' ? 'unblock' : task.priority === '低' ? 'background' : 'commitment',
  }
  db.prepare('INSERT INTO investments(taskId,data) VALUES (?,?)').run(id, JSON.stringify(investment))
  return investment
}

function taskInvestment(db: DatabaseSync, id: number): Investment {
  return readInvestment(db, 'task', id) ?? investTask(db, id)
}

export function investRun(db: DatabaseSync, id: string, taskId: number, origin?: string | null) {
  const investment = (origin && readInvestment(db, 'run', origin)) || taskInvestment(db, taskId)
  db.prepare('INSERT INTO investments(runId,data) VALUES (?,?)').run(id, JSON.stringify(investment))
}

export function investMail(db: DatabaseSync, id: number, replyTo: number | null, source?: { runId: string; from?: unknown }) {
  const prior = replyTo && readInvestment(db, 'mail', replyTo)
  const work = source && readInvestment(db, 'run', source.runId)
  const investment: Investment = prior || (source?.from && work) || {
    account: work?.account ?? `topic:${replyTo ?? id}`, reason: '等待答复', urgency: 'interactive',
  }
  db.prepare('INSERT INTO investments(mailId,data) VALUES (?,?)').run(id, JSON.stringify(investment))
}
