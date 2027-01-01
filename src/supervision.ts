import type { DatabaseSync } from 'node:sqlite'
import { isSqliteBusy } from './sqlite-lock.ts'

export function temporaryFailure(error: unknown) {
  return /\b(?:408|429|50[0234]|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|ECONNRESET|ECONNREFUSED|ENOTFOUND)\b|connection (?:error|closed|reset)|network error|fetch failed|timed? ?out|网络连接|会话仍被占用/i.test(String(error))
}

type State = 'active' | 'retry' | 'blocked' | 'waiting' | 'resumed' | 'done'
type Effect = () => void
interface Host {
  commit<T>(write: (after: Effect[]) => T): T
  retry(id: string, after: Effect[]): string
}

export function supervision(db: DatabaseSync, host: Host) {
  db.exec(`CREATE TABLE IF NOT EXISTS supervised_runs(
    runId TEXT PRIMARY KEY REFERENCES runs, batch TEXT NOT NULL REFERENCES runs,
    leader TEXT REFERENCES runs, attempt INTEGER NOT NULL, state TEXT NOT NULL,
    detail TEXT, dueAt TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS supervised_pending ON supervised_runs(state,dueAt);
  CREATE INDEX IF NOT EXISTS supervised_children ON supervised_runs(leader);
  CREATE INDEX IF NOT EXISTS run_retries ON runs(retryOf);`)
  const update = db.prepare(`UPDATE supervised_runs SET state=?,detail=?,dueAt=? WHERE runId=?
    AND (state<>? OR detail IS NOT ? OR dueAt IS NOT ?)`)
  function mark(id: string, state: State, detail: string | null = null, dueAt: string | null = null) {
    update.run(state, detail, dueAt, id, state, detail, dueAt)
  }
  function track(id: string, previous?: string) {
    const prior = previous && db.prepare('SELECT batch,attempt FROM supervised_runs WHERE runId=?').get(previous)
    db.prepare("INSERT INTO supervised_runs(runId,batch,attempt,state) VALUES (?,?,?,'active')")
      .run(id, prior ? prior.batch : id, prior ? Number(prior.attempt) + 1 : 0)
    if (prior) mark(previous!, 'resumed', '已创建接续执行，原尝试和操作回执保留')
  }
  function link(id: string, leader: string) {
    db.prepare(`UPDATE supervised_runs SET leader=(SELECT batch FROM supervised_runs WHERE runId=?) WHERE runId=?
      AND EXISTS (SELECT 1 FROM runs c JOIN tasks t ON t.id=c.taskId JOIN runs p ON p.taskId=t.parentTaskId
        WHERE c.id=? AND p.id=?)`).run(leader, id, id, leader)
  }
  const children = db.prepare(`WITH RECURSIVE chain(planId,id) AS (
    SELECT p.planId,p.runId FROM supervised_runs child JOIN work_plans p ON p.runId=child.runId
      JOIN tasks c ON c.id=p.taskId JOIN runs owner ON owner.id=:id JOIN tasks t ON t.id=owner.taskId
      WHERE child.leader=(SELECT batch FROM supervised_runs WHERE runId=:id)
        AND c.parentTaskId=t.id AND c.projectId IS t.projectId AND p.retired IS NULL
    UNION SELECT c.planId,r.id FROM chain c JOIN runs r ON r.resumedFrom=c.id
    UNION SELECT c.planId,r.id FROM chain c JOIN runs r ON r.retryOf=c.id
    UNION SELECT c.planId,r.id FROM chain c JOIN board b ON b.runId=c.id JOIN runs r ON r.replyTo=b.id
  ) SELECT r.taskId,r.id,r.status,
    EXISTS(SELECT 1 FROM child_reviews WHERE reviewerRunId=:id AND runId=r.id) reviewed,
    r.status='running' OR s.state='retry' OR r.id IN (SELECT id FROM pending_rounds) pending,
    (SELECT id FROM pending_questions WHERE runId=r.id LIMIT 1) questionId,
    CASE WHEN d.id IS NOT NULL THEN d.revision END revision, d.id IS NOT NULL delivered
    FROM chain c JOIN runs r ON r.id=c.id LEFT JOIN supervised_runs s ON s.runId=r.id
      LEFT JOIN deliveries d ON d.id=r.id AND d.rejectedAt IS NULL
    WHERE NOT EXISTS (SELECT 1 FROM runs x WHERE x.retryOf=r.id OR x.resumedFrom=r.id)
      AND NOT EXISTS (SELECT 1 FROM board b JOIN runs x ON x.replyTo=b.id WHERE b.runId=r.id)
    ORDER BY c.planId`)
  function collect(id: string) {
    const reports = children.all({ id })
    const moved = db.prepare(`SELECT p.taskId FROM supervised_runs child JOIN work_plans p ON p.runId=child.runId
      JOIN tasks c ON c.id=p.taskId JOIN runs owner ON owner.id=? JOIN tasks t ON t.id=owner.taskId
      WHERE child.leader=(SELECT batch FROM supervised_runs WHERE runId=?) AND p.retired IS NULL
        AND c.parentTaskId=t.id AND c.projectId IS NOT t.projectId`)
    for (const row of moved.all(id, id)) reports.push({ taskId: row.taskId, status: '项目已变化', pending: 0, delivered: 0 })
    if (!reports.length) return
    const pending = reports.filter(r => r.pending)
    const remaining = pending.length ? '，等待 ' + pending.map(r => '#' + r.taskId).join('、') : ''
    const blocked = reports.filter(r => !r.pending && !r.delivered)
    const issues = blocked.map(r => '#' + r.taskId + (r.questionId ? ' 待答复' : ' 未交付'))
    const detail = [`子任务已回报 ${reports.length - pending.length}/${reports.length}，交付 ${reports.filter(r => r.delivered).length} 份${remaining}`, ...issues].join('；')
    return { reports, pending: !!pending.length, detail }
  }
  function unreviewed(id: string) {
    const batch = collect(id)
    return batch?.reports.some(r => !r.reviewed) ? batch : undefined
  }
  function join(id: string) {
    const batch = unreviewed(id)
    if (!batch) return false
    mark(id, 'waiting', batch.detail)
    db.prepare(`UPDATE runs SET nextStep=coalesce(nextStep,?) WHERE id=?`).run(
      '核对子任务结果，失败或不足时调整分工、返工，复核采用后验证整体交付', id)
    return true
  }
  function recheck(id: string, gaps: string[]) {
    if (!gaps.length) return
    const prior = db.prepare(`SELECT previous.id,
        EXISTS(SELECT 1 FROM supervised_runs child WHERE child.leader=parent.batch) AS joined,
        EXISTS(SELECT 1 FROM overall_deliveries WHERE runId=previous.id) AS checked
      FROM supervised_runs s JOIN runs first ON first.id=s.batch JOIN runs previous ON previous.id=first.resumedFrom
      JOIN supervised_runs parent ON parent.runId=previous.id WHERE s.runId=?`).get(id)
    if (prior?.joined) {
      mark(id, 'waiting', '整体核对仍有缺口，自动安排补查')
      db.prepare('UPDATE runs SET nextStep=? WHERE id=?').run(
        '上轮尚未满足整体要求。针对缺口补查、返工并复验，不重复已完成的工作。', id)
    } else if (prior?.checked) {
      mark(id, 'blocked', '复验后仍有缺口，仅保留阶段成果，不重复空转')
    }
  }
  const pending = db.prepare(`SELECT r.id,r.status,r.taskId,r.error,r.promptDeliveryState,s.attempt,s.state,s.dueAt,
      json_extract(r.intent,'$.program.step.retries') programRetries,
      EXISTS(SELECT 1 FROM continuations WHERE runId IN (r.id,s.batch)) continuation,
      EXISTS(SELECT 1 FROM supervised_runs first WHERE first.runId=s.batch AND first.leader IS NOT NULL) child,
      t.archivedAt,t.canceledAt,t.closedAt,t.workRevision<>r.workRevision OR r.ownerChangeId IS NOT
        (SELECT max(id) FROM team_changes WHERE taskId=t.id AND kind='transfer') AS invalidated,
      EXISTS(SELECT 1 FROM runs x WHERE x.retryOf=r.id) continued,
      EXISTS(SELECT 1 FROM runs x WHERE x.taskId=r.taskId AND x.rowid>r.rowid AND x.parentRunId IS NULL
        AND x.autonomous=1 AND x.transferId=r.transferId) superseded
    FROM supervised_runs s JOIN runs r ON r.id=s.runId JOIN tasks t ON t.id=r.taskId
    WHERE s.state IN ('active','retry') AND r.status<>'running'`)
  function reconcile(now = Date.now()) {
    for (const row of pending.all()) {
      const id = String(row.id)
      if (row.continued || row.status === 'succeeded' || row.status === 'stopped') {
        mark(id, 'done')
        continue
      }
      if (row.status === 'interrupted' && (row.continuation || row.programRetries !== null)) {
        mark(id, 'blocked', '接续已失联，请先核对投递和执行结果')
        continue
      }
      if (row.invalidated || row.archivedAt || row.canceledAt || row.closedAt || row.superseded) {
        mark(id, 'blocked', '工作、责任或安排已变化，不再自动接续')
        continue
      }
      const attempt = Number(row.attempt)
      const interrupted = row.status === 'interrupted'
      const idle = row.error === '长时间无进展，已停止本次执行'
      const transient = temporaryFailure(row.error)
      const program = row.programRetries !== null
      if (!program && !interrupted && !idle && !transient) {
        mark(id, 'blocked', '执行失败，请核对执行记录和操作回执')
        continue
      }
      if (attempt >= (program ? Number(row.programRetries) : transient && !row.child ? 48 : 3)) {
        mark(id, 'blocked', '连续恢复未完成，已停止重复尝试')
        continue
      }
      if (!row.dueAt) {
        const wait = program ? 1000 * 2 ** attempt : interrupted && !attempt && row.promptDeliveryState !== 'unknown' ? 0 : Math.min(1800000, 5000 * 2 ** attempt)
        const reason = program ? '程序未交付' : interrupted ? '服务中断' : idle ? '长时间无进展' : '请求暂时失败'
        mark(id, 'retry', `${reason}，等待第 ${attempt + 1} 次自动接续`, new Date(now + wait).toISOString())
        if (wait) continue
      } else if (Date.parse(String(row.dueAt)) > now) continue
      if (!program && row.promptDeliveryState !== 'received' && row.promptDeliveryState !== 'unsent') {
        mark(id, 'blocked', '原请求送达状态未知，不重复投递')
        continue
      }
      try {
        host.commit(after => host.retry(id, after))
      } catch (error) {
        if (isSqliteBusy(error)) return
        mark(id, 'blocked', '原安排或版本无法安全接续，请核对执行记录')
      }
    }
  }
  function withdraw(taskId: number) {
    db.prepare(`UPDATE supervised_runs SET state='blocked',detail='工作或安排已变化，停止自动接续',dueAt=NULL
      WHERE state='retry' AND runId IN (SELECT id FROM runs WHERE taskId=?)`).run(taskId)
  }
  function stop(id: string) {
    return !!db.prepare("UPDATE supervised_runs SET state='blocked',detail='已停止自动接续',dueAt=NULL WHERE runId=? AND state='retry'").run(id).changes
  }
  function visible() {
    return new Map(db.prepare("SELECT runId,state,detail,dueAt FROM supervised_runs WHERE state NOT IN ('active','done')").all()
      .map(({ runId, ...value }) => [String(runId), value]))
  }
  return { track, link, collect, join, unreviewed, recheck, mark, reconcile, withdraw, stop, visible }
}
