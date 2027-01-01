import { createHash } from 'node:crypto'
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'
import type { DatabaseSync } from 'node:sqlite'

export type ExternalAction = { server: string; tool: string; operationId?: string; connection: string; private?: boolean; effect?: string; field?: string }

export function receiptConflict(original: ExternalAction, action: ExternalAction & { effect: string }) {
  if (original.connection !== action.connection || original.field !== action.field)
    return '服务连接或操作号约定已变化，原回执不能用于本次操作，待核对。'
  return original.effect !== action.effect ? '无法确认本次输入与原操作的关系，待核对。' : null
}

export function installActionReferences(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS run_action_refs (
    runId TEXT NOT NULL REFERENCES runs, actionId INTEGER NOT NULL REFERENCES run_actions,
    PRIMARY KEY(runId, actionId)
  ) STRICT`)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('run_action_refs') WHERE name='conflict'").get()) {
    db.exec('ALTER TABLE run_action_refs ADD COLUMN conflict TEXT')
  }
}

export function fingerprint(value: unknown) {
  const json = JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v)
  return createHash('sha256').update(json).digest('hex')
}

// Only retries inherit local work. External effects also belong to the
// arrangement: its owner, assigned Runs and inline reviews. A separately
// requested review has a sourceRunId and is not part of that arrangement.
// Reconcile only this branch's effects. For duplicate suppression alone, walk
// up to the whole arrangement; never give a member a sibling's action notes.
function scope(claim = false) {
  return `WITH RECURSIVE lineage(id) AS (
    VALUES (:id)
    UNION SELECT coalesce(r.retryOf,r.resumedFrom) FROM runs r JOIN lineage l ON r.id=l.id
    ${claim ? 'UNION SELECT r.parentRunId FROM runs r JOIN lineage l ON r.id=l.id WHERE r.sourceRunId IS NULL' : ''}
  ), related(id) AS (
    SELECT id FROM lineage UNION SELECT r.id FROM runs r JOIN related p ON r.parentRunId=p.id WHERE r.sourceRunId IS NULL
  )`
}
export function actionJournal(db: DatabaseSync, id: string, privateMail = false, assertCurrent?: (id: string, consultation: boolean, evidence?: boolean) => void) {
  const history = db.prepare(`${scope()}, attempts(id) AS (
    SELECT retryOf FROM runs WHERE id=:id UNION SELECT r.retryOf FROM runs r JOIN attempts a ON r.id=a.id
  ) SELECT *,runId IN attempts AS own FROM run_actions WHERE runId IN attempts OR
    id IN (SELECT actionId FROM run_action_refs WHERE runId IN related) OR
    (external IS NOT NULL AND runId IN related AND EXISTS
      (SELECT 1 FROM runs WHERE id=:id AND (resumedFrom IS NOT NULL OR retryOf IS NOT NULL))) ORDER BY id`)
  const claimed = db.prepare(`${scope(true)} SELECT state FROM run_actions WHERE runId IN related AND external IS NOT NULL AND fingerprint=:key`)
  const pendingActions = db.prepare(`SELECT * FROM run_actions WHERE (state IS NULL OR (external IS NOT NULL AND state='failed')) AND
    (runId=:id OR id IN (SELECT actionId FROM run_action_refs WHERE runId=:id) OR (external IS NOT NULL AND runId IN
      (SELECT id FROM runs WHERE parentRunId=:id AND sourceRunId IS NULL)))`)
  const keys = new Map<string, 'pending' | 'completed'>()
  const local = ['bash', 'write', 'edit']
  const tree = () => db.prepare("SELECT json_extract(data,'$.tree') AS tree FROM revisions WHERE runId=?").get(id)?.tree
  async function reconcile(lookup: (action: ExternalAction) => Promise<unknown>, final = false) {
    const mismatch = db.prepare(`SELECT conflict FROM run_action_refs WHERE runId=? AND conflict IS NOT NULL`).get(id)
    if (mismatch) throw Error(String(mismatch.conflict))
    const notes = []
    const receipts = []
    for (const row of (final ? pendingActions : history).all({ id })) {
      const action: ExternalAction | undefined = row.external ? JSON.parse(String(row.external)) : undefined
      let state: unknown = row.state
      if (state === 'failed' && !action) continue
      if (!state && !action && local.includes(String(row.label)) && !final) {
        notes.push(`${row.label} 中断，未确认的副本改动不计入进度，请按已保存快照核对`)
        continue
      }
      if (!state && action) {
        try { state = await lookup(action) }
        catch { state = 'unknown' }
        if (state === 'completed') db.prepare("UPDATE run_actions SET state='completed' WHERE id=?").run(row.id)
      }
      if (state !== 'completed') {
        const reason = state === 'running' ? '仍在运行' : state === 'failed' ? '提供方报告失败，外部影响未明' : '结果未知'
        throw Error(`${row.label} ${reason}，待核对。请查原操作记录，确认完成后再继续；本次未${final ? '交付' : '投递'}。`)
      }
      keys.set(String(row.fingerprint), 'completed')
      notes.push(local.includes(String(row.label)) && !action
        ? `${row.label} 已在当时的副本完成，请按恢复的快照核对，变更后可复验`
        : `${row.label} 已核实完成，不重复执行`)
      if (row.own && action?.operationId && !action.private) receipts.push(JSON.stringify({ service: action.server, tool: action.tool, operationId: action.operationId }))
    }
    const note = notes.join('；')
    if (note) db.prepare("UPDATE runs SET recovery=coalesce(recovery || '。','') || ? WHERE id=?").run(note, id)
    return [note, ...receipts].join('\n')
  }
  function check(key: string, evidence = false, action?: ExternalAction & { effect: string }) {
    assertCurrent?.(id, privateMail, evidence)
    const record = claimed.get({ id, key })
    if (keys.get(key) === 'completed' || record?.state === 'completed') {
      // Even a known operation number must match the connection and business input.
      if (action) linkExternal(key, action)
      throw Error('原动作已核实完成，未重复执行。请使用已有结果。')
    }
    if (keys.has(key) || record) throw Error('原动作尚待核对，未重复执行。')
  }
  function begin(label: string, key: string, external?: ExternalAction) {
    // Recheck synchronously at reservation: another invocation can finish
    // discovery or approval while the first caller is awaiting it.
    check(key)
    if (external && privateMail) {
      label = '定向咨询中的外部动作'
      external.private = true
    }
    const row = db.prepare('INSERT INTO run_actions(runId,label,fingerprint,external) VALUES (?,?,?,?)')
      .run(id, label, key, external ? JSON.stringify(external) : null)
    keys.set(key, 'pending')
    return (state: 'completed' | 'failed' = 'completed', resultKey = key) => {
      db.prepare('UPDATE run_actions SET state=?,fingerprint=? WHERE id=?').run(state, resultKey, row.lastInsertRowid)
      keys.delete(key)
      if (state === 'completed') keys.set(resultKey, state)
    }
  }
  function reserveExternal(key: string, action: ExternalAction & { effect: string }) {
    assertCurrent?.(id, privateMail)
    if (linkExternal(key, action)) return null
    return begin(`${action.server} / ${action.tool}`, key, action)
  }
  function linkExternal(key: string, action: ExternalAction & { effect: string }) {
    const prior = db.prepare(`SELECT a.id,a.state,a.external FROM run_actions a JOIN runs r ON a.runId=r.id
      WHERE r.taskId=(SELECT taskId FROM runs WHERE id=:id) AND a.external IS NOT NULL
        AND json_extract(a.external,'$.server')=:server AND json_extract(a.external,'$.tool')=:tool
        AND (a.fingerprint=:key OR json_extract(a.external,'$.effect')=:effect OR
          (a.state IS NULL AND (:field IS NULL OR json_extract(a.external,'$.field') IS NOT :field)))
      ORDER BY a.state IS NULL DESC, a.fingerprint=:key DESC LIMIT 1`)
      .get({ id, key, server: action.server, tool: action.tool, effect: action.effect, field: action.field ?? null })
    if (!prior) return false
    const original: ExternalAction = JSON.parse(String(prior.external))
    const conflict = receiptConflict(original, action)
    db.prepare(`INSERT INTO run_action_refs(runId,actionId,conflict) VALUES (?,?,?)
      ON CONFLICT(runId,actionId) DO UPDATE SET conflict=coalesce(conflict,excluded.conflict)`).run(id, prior.id, conflict)
    if (conflict) throw Error(conflict)
    if (prior.state === 'completed') throw Error('原动作已核实完成，未重复执行。请使用已有结果。')
    return true
  }
  // Local dispatch and its receipt commit together. Validation errors leave
  // neither a phantom pending action nor an untracked message/child Run.
  function dispatch<T>(label: string, key: string, send: () => T) {
    check(key, label === 'post_board')
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = send()
      db.prepare("INSERT INTO run_actions(runId,label,fingerprint,state) VALUES (?,?,?,'completed')").run(id, label, key)
      db.exec('COMMIT')
      keys.set(key, 'completed')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  // Pi emits these hooks for nested calls (including codemode) as well.
  // ask_human and dispatch_team only take effect in the final Run transaction.
  function observe(checkpoint?: () => Promise<void>): ExtensionFactory {
    const pending = new Map<string, ReturnType<typeof begin>>()
    const skip = ['codemode', 'image_gen', 'post_board', 'record_documentation', 'consult', 'request_review', 'mcp_call', 'mcp_list', 'load_skill', 'read_board', 'read', 'ls', 'grep', 'ask_human', 'dispatch_team',
      'complete_task', 'submit_delivery', 'artifact_help', 'prepare_artifact', 'check_artifact_view', 'read_plan', 'read_children', 'deliver_feedback', 'verify_feedback', 'conclude_overall', 'revise_child', 'integrate_candidate']
    // A rejected local transaction has no side effect. Unknown external actions still require reconciliation.
    const transactional = ['plan_work', 'manage_work', 'verify_requirement', 'review_child', 'task_dependencies']
    return pi => {
      pi.on('tool_call', event => {
        try { assertCurrent?.(id, privateMail, event.toolName === 'post_board') }
        catch (error) { return { block: true, reason: String(error) } }
        if (skip.includes(event.toolName)) return
        if (event.toolName === 'task_dependencies' && event.input.op === 'list') return
        // Filing and starting already return the saved task/run for this plan revision.
        if (event.toolName === 'manage_work' && ['file', 'start'].includes(String(event.input.action))) return
        const isolated = local.includes(event.toolName)
        // Inspection edits are deliberately discarded. The pinned input tree
        // does not represent that disposable copy after an experiment.
        if (isolated && !checkpoint) return
        const key = isolated ? fingerprint([event.toolName, event.input, tree()]) : fingerprint([event.toolName, event.input])
        if (keys.has(key)) return { block: true, reason: '原动作已登记，未重复执行。' }
        pending.set(event.toolCallId, begin(event.toolName, key))
      })
      pi.on('tool_result', async event => {
        if (event.toolName === 'image_gen' && !event.isError) await checkpoint?.()
        const finish = pending.get(event.toolCallId)
        if (!finish) return
        pending.delete(event.toolCallId)
        if (local.includes(event.toolName)) {
          await checkpoint?.()
          // These operations only affect the disposable copy. A successful
          // result applies to its saved tree, not to later edits.
          finish(event.isError ? 'failed' : 'completed', fingerprint([event.toolName, event.input, tree()]))
        } else {
          if (!event.isError) finish()
          else if (transactional.includes(event.toolName)) finish('failed')
        }
      })
    }
  }
  return { check, begin, reserveExternal, dispatch, reconcile, observe }
}
export type ActionJournal = ReturnType<typeof actionJournal>
