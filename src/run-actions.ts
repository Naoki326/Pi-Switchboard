import { createHash } from 'node:crypto'
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'
import type { DatabaseSync } from 'node:sqlite'

export type ExternalAction = { server: string; tool: string; operationId?: string; connection: string }
export function fingerprint(value: unknown) {
  const json = JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v)
  return createHash('sha256').update(json).digest('hex')
}

// One journal per Run. Read through the retry chain, never through the task's
// latest activity. A new delegation is not a replay of the same request.
export function actionJournal(db: DatabaseSync, id: string) {
  const history = db.prepare(`WITH RECURSIVE previous(id) AS (
    SELECT retryOf FROM runs WHERE id=? UNION SELECT r.retryOf FROM runs r JOIN previous p ON p.id=r.id
  ) SELECT * FROM run_actions WHERE runId IN previous ORDER BY id`).all(id)
  const completed = new Set<string>()
  async function reconcile(lookup: (action: ExternalAction) => Promise<unknown>) {
    const notes = []
    const receipts = []
    for (const row of history) {
      const action: ExternalAction | undefined = row.external ? JSON.parse(String(row.external)) : undefined
      let state: unknown = row.state
      if (!state && action) {
        try { state = await lookup(action) }
        catch { state = 'unknown' }
        if (state === 'completed') db.prepare("UPDATE run_actions SET state='completed' WHERE id=?").run(row.id)
      }
      if (state !== 'completed') {
        throw Error(`${row.label} ${state === 'running' ? '仍在运行' : '结果未知'}，待核对。请查原操作记录，确认完成后再继续；本次未投递。`)
      }
      completed.add(String(row.fingerprint))
      notes.push(`${row.label} 已核实完成，不重复执行`)
      if (action?.operationId) receipts.push(JSON.stringify({ service: action.server, tool: action.tool, operationId: action.operationId }))
    }
    const note = notes.join('；')
    if (note) db.prepare('UPDATE runs SET recovery=? WHERE id=?').run(note, id)
    return [note, ...receipts].join('\n')
  }
  function check(key: string) {
    if (completed.has(key)) throw Error('原动作已核实完成，未重复执行。请使用已有结果。')
  }
  function begin(label: string, key: string, external?: ExternalAction) {
    const row = db.prepare('INSERT INTO run_actions(runId,label,fingerprint,external) VALUES (?,?,?,?)')
      .run(id, label, key, external ? JSON.stringify(external) : null)
    return () => db.prepare("UPDATE run_actions SET state='completed' WHERE id=?").run(row.lastInsertRowid)
  }
  // Pi emits these hooks for nested calls (including codemode) as well.
  // ask_human and dispatch_team only take effect in the final Run transaction.
  function observe(checkpoint?: () => Promise<void>): ExtensionFactory {
    const pending = new Map<string, ReturnType<typeof begin>>()
    const skip = ['codemode', 'mcp_call', 'mcp_list', 'load_skill', 'read_board', 'read', 'ls', 'grep', 'ask_human', 'dispatch_team']
    return pi => {
      pi.on('tool_call', event => {
        if (skip.includes(event.toolName)) return
        const key = fingerprint([event.toolName, event.input])
        if (completed.has(key)) return { block: true, reason: '原动作已核实完成，未重复执行。' }
        pending.set(event.toolCallId, begin(event.toolName, key))
      })
      pi.on('tool_result', async event => {
        const finish = pending.get(event.toolCallId)
        if (!finish) return
        pending.delete(event.toolCallId)
        if (['bash', 'write', 'edit', 'image_gen'].includes(event.toolName)) await checkpoint?.()
        if (!event.isError) finish()
      })
    }
  }
  return { check, begin, reconcile, observe }
}
export type ActionJournal = ReturnType<typeof actionJournal>
