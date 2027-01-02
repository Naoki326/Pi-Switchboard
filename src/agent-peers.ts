import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import type { Message } from '@a2a-js/sdk'
import { discoverA2aClient, TaskState, type A2aPeerBinding, type A2aTask } from './a2a-client.ts'
import { messageText, textPart } from './agent-messages.ts'
import { fingerprint } from './run-actions.ts'

export type ExchangeKind = 'consult' | 'review' | 'round-private' | 'round-public'
export type Exchange = {
  id: string; runId: string; agentId: number; executor: string; kind: ExchangeKind; state: 'queued' | 'sending' | 'waiting' | 'attention' | 'finished' | 'unknown';
  binding: string; message: string; card: string | null; taskId: string | null; contextId: string | null;
  receipt: string | null; error: string | null; withdrawn: number; cancelSent: number;
}

export function agentPeers(db: DatabaseSync, dir: string, assertCurrent?: (row: Exchange) => void) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_exchanges (
    id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES runs(id), agentId INTEGER NOT NULL, executor TEXT NOT NULL,
    kind TEXT NOT NULL, state TEXT NOT NULL, binding TEXT NOT NULL, message TEXT NOT NULL, effect TEXT NOT NULL,
    card TEXT, taskId TEXT, contextId TEXT, receipt TEXT, error TEXT, withdrawn INTEGER NOT NULL DEFAULT 0,
    cancelSent INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX IF NOT EXISTS agent_exchange_run ON agent_exchanges(runId);`)
  db.prepare(`UPDATE agent_exchanges SET state='unknown',error='消息已登记发送，未取得对端回执，不重发'
    WHERE state='sending'`).run()
  const active = new Map<string, { controller: AbortController; finished: PromiseWithResolvers<void> }>()
  let closing = false
  const get = (id: string) => db.prepare('SELECT * FROM agent_exchanges WHERE id=?').get(id) as Exchange | undefined

  function peer(agentId: number): A2aPeerBinding | undefined {
    if (process.env.SWITCHBOARD_LAB !== '1') return
    let raw: unknown
    try { raw = JSON.parse(readFileSync(join(dir, 'a2a.json'), 'utf8')).peers?.[String(agentId)] }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
    if (raw === undefined) return
    if (!raw || typeof raw !== 'object' || !('endpoint' in raw) || typeof raw.endpoint !== 'string' ||
      ('tenant' in raw && typeof raw.tenant !== 'string')) throw Error('A2A 成员绑定无效')
    return { endpoint: raw.endpoint, tenant: 'tenant' in raw ? raw.tenant as string : undefined }
  }

  function reserve(runId: string, member: { id: number; name: string }, kind: ExchangeKind, binding: A2aPeerBinding, message: Message) {
    const personal = kind === 'consult' || kind === 'round-private'
    const effect = fingerprint([personal, binding, messageText(message)])
    const prior = db.prepare(`SELECT e.id FROM agent_exchanges e JOIN runs r ON r.id=e.runId JOIN runs n ON n.id=?
      WHERE r.taskId=n.taskId AND e.effect=? AND (r.id=n.id OR r.id=n.retryOf OR
        e.state IN ('queued','sending','unknown','waiting','attention'))`).get(runId, effect)
    if (prior) throw Error('同一 A2A 委托已有登记，请核对原回执，不重新发送')
    db.prepare(`INSERT INTO agent_exchanges(id,runId,agentId,executor,kind,state,binding,message,effect)
      VALUES (?,?,?,?,?,'queued',?,?,?)`).run(message.messageId, runId, member.id, member.name, kind,
        JSON.stringify(binding), JSON.stringify(message), effect)
    return message.messageId
  }

  function saveTask(id: string, task: A2aTask, expectedContext: string | null) {
    if (expectedContext !== null && task.contextId !== expectedContext) throw Error('A2A 任务上下文已变化')
    const state = task.status.state
    const waiting = state === TaskState.TASK_STATE_SUBMITTED || state === TaskState.TASK_STATE_WORKING
    const attention = state === TaskState.TASK_STATE_INPUT_REQUIRED || state === TaskState.TASK_STATE_AUTH_REQUIRED
    const terminal = state === TaskState.TASK_STATE_COMPLETED || state === TaskState.TASK_STATE_FAILED ||
      state === TaskState.TASK_STATE_CANCELED || state === TaskState.TASK_STATE_REJECTED
    const local = terminal ? 'finished' : waiting ? 'waiting' : attention ? 'attention' : 'unknown'
    db.prepare(`UPDATE agent_exchanges SET state=?,taskId=?,contextId=?,receipt=?,error=? WHERE id=?`)
      .run(local, task.id, task.contextId, JSON.stringify(task), local === 'unknown' ? '对端未返回可识别的任务状态' : null, id)
  }

  async function advance(id: string) {
    const row = get(id)
    if (closing || !row || active.has(id) || row.state === 'finished' || (row.state === 'unknown' && !row.taskId)) return
    const stop = new AbortController()
    const finished = Promise.withResolvers<void>()
    active.set(id, { controller: stop, finished })
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)])
    try {
      const client = await discoverA2aClient(JSON.parse(row.binding), signal)
      const current = get(id)!
      const card = JSON.stringify([client.card.name, client.card.version, client.protocolVersion])
      if (current.card !== null && current.card !== card) throw Error('A2A 对端身份或版本已变化，未重发或接受回报')
      if (current.state === 'queued') {
        if (current.withdrawn) return
        assertCurrent?.(current)
        db.prepare(`UPDATE agent_exchanges SET state='sending',card=? WHERE id=? AND state='queued'`).run(card, id)
        const message: Message = JSON.parse(current.message)
        const response = await client.send({ messageId: id, parts: [textPart(messageText(message))],
          metadata: { 'switchboard.operation': current.kind } }, signal)
        if (response.kind === 'task') saveTask(id, response.task, null)
        else db.prepare(`UPDATE agent_exchanges SET state='finished',contextId=?,receipt=?,error=NULL WHERE id=?`)
          .run(response.message.contextId, JSON.stringify(response.message), id)
      } else if (current.taskId) {
        const cancel = current.withdrawn && !current.cancelSent
        if (cancel) db.prepare('UPDATE agent_exchanges SET cancelSent=1 WHERE id=?').run(id)
        const task = await (cancel ? client.cancelTask(current.taskId, signal) : client.getTask(current.taskId, signal))
        saveTask(id, task, current.contextId)
      }
    } catch (error) {
      const current = get(id)!
      const next = current.state === 'sending' ? 'unknown' : current.state === 'queued' ? 'finished' : current.state
      db.prepare('UPDATE agent_exchanges SET state=?,error=? WHERE id=?').run(next, error instanceof Error ? error.message : String(error), id)
    } finally {
      active.delete(id)
      finished.resolve()
    }
  }

  function withdraw(runId: string) {
    db.prepare(`UPDATE agent_exchanges SET withdrawn=1,state=CASE WHEN state='queued' THEN 'finished' ELSE state END
      WHERE runId=? AND NOT withdrawn`).run(runId)
  }

  function reconcile() {
    if (closing || process.env.SWITCHBOARD_LAB !== '1') return
    db.exec(`UPDATE agent_exchanges SET withdrawn=1,state=CASE WHEN state='queued' THEN 'finished' ELSE state END
      WHERE NOT withdrawn AND state IN ('queued','sending','waiting') AND (
        (kind IN ('round-private','round-public') AND runId NOT IN (SELECT id FROM pending_rounds)) OR
        (kind IN ('consult','review') AND runId NOT IN (SELECT id FROM runs WHERE status='running')))`)
    for (const row of db.prepare(`SELECT id FROM agent_exchanges WHERE state IN ('queued','waiting') OR
      (state='unknown' AND taskId IS NOT NULL) OR (state='attention' AND withdrawn AND NOT cancelSent)`).all())
      void advance(String(row.id)).catch(error => console.error('A2A 回执未能保存', error))
  }

  function describe(row: Exchange) {
    const receipt: Message | A2aTask | undefined = row.receipt ? JSON.parse(row.receipt) : undefined
    const task = receipt && 'status' in receipt ? receipt : undefined
    const message = task?.status.message ?? (receipt && 'messageId' in receipt ? receipt : undefined)
    const state = row.state === 'unknown' ? 'unknown' : task ? TaskState[task.status.state] : row.state
    const success = !row.withdrawn && (task ? task.status.state === TaskState.TASK_STATE_COMPLETED : !!message)
    const artifacts = task?.artifacts.map(({ artifactId, name, parts }) => ({ artifactId, name,
      text: messageText({ parts }), unimported: parts.some(part => part.content?.$case !== 'text') }))
    return { executor: row.executor, id: row.id, question: messageText(JSON.parse(row.message)), status: state,
      answer: messageText(message), artifacts, error: row.error ?? undefined, success }
  }

  function round(runId: string) {
    const rows = db.prepare(`SELECT * FROM agent_exchanges WHERE runId=? AND NOT withdrawn
      AND kind IN ('round-private','round-public') ORDER BY rowid`).all(runId) as Exchange[]
    if (rows.some(row => !['finished', 'unknown', 'attention'].includes(row.state))) return
    return { reports: rows.filter(row => row.kind === 'round-public').map(describe),
      replies: rows.filter(row => row.kind === 'round-private').map(describe) }
  }

  async function answer(id: string, runId: string, signal: AbortSignal) {
    const stop = () => {
      db.prepare(`UPDATE agent_exchanges SET withdrawn=1,state=CASE WHEN state='queued' THEN 'finished' ELSE state END
        WHERE id=? AND runId=?`).run(id, runId)
      active.get(id)?.controller.abort(signal.reason)
    }
    signal.throwIfAborted()
    signal.addEventListener('abort', stop, { once: true })
    try {
      for (;;) {
        await advance(id)
        signal.throwIfAborted()
        const row = get(id)!
        if (row.state === 'finished' || row.state === 'unknown' || row.state === 'attention') {
          const result = describe(row)
          if (!result.success) throw Error(`A2A ${result.status}：${result.error ?? result.answer}`)
          return [result.answer, ...result.artifacts?.map(a => a.text) ?? []].filter(Boolean).join('\n')
        }
        await wait(1000, undefined, { signal })
      }
    } finally { signal.removeEventListener('abort', stop) }
  }
  function receipts(runId: string) {
    return (db.prepare(`SELECT * FROM agent_exchanges WHERE runId=? ORDER BY rowid`).all(runId) as Exchange[])
      .map(row => ({ messageId: row.id, executor: row.executor, kind: row.kind, state: describe(row).status,
        taskId: row.taskId, contextId: row.contextId, withdrawn: !!row.withdrawn, error: row.error }))
  }

  async function close() {
    closing = true
    const pending = [...active.values()]
    for (const { controller } of pending) controller.abort()
    await Promise.all(pending.map(({ finished }) => finished.promise))
  }
  return { peer, reserve, reconcile, round, withdraw, answer, receipts, close }
}
