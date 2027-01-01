import type { DatabaseSync } from 'node:sqlite'
import type { Express } from 'express'
import { canReview } from './board.ts'
import type { Acceptance } from './model.ts'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'

// Runs own the complete report and snapshot. The decision points to that immutable
// delivery, not the latest run (which may not be the one the user chose).
export function acceptanceHistory(db: DatabaseSync) {
  if (db.prepare('PRAGMA user_version').get()?.user_version === 10) {
    db.exec(`BEGIN;
      ALTER TABLE tasks ADD COLUMN cycle INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE runs ADD COLUMN cycle INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE acceptances (
        id INTEGER PRIMARY KEY, taskId INTEGER NOT NULL REFERENCES tasks, cycle INTEGER NOT NULL,
        runId TEXT REFERENCES runs, revision TEXT, actor TEXT, acceptedAt TEXT NOT NULL,
        conclusion TEXT NOT NULL, UNIQUE(taskId,cycle)
      ) STRICT;
      INSERT INTO acceptances(taskId,cycle,runId,revision,acceptedAt,conclusion)
        SELECT t.id,0,r.id,r.revision,t.acceptedAt,'通过' FROM tasks t
        LEFT JOIN runs r ON r.taskId=t.id AND r.id=t.acceptedRunId WHERE t.acceptedAt IS NOT NULL;
      ALTER TABLE board ADD COLUMN acceptanceId INTEGER REFERENCES acceptances;
      PRAGMA user_version = 11;
      COMMIT;`)
  }
  // Do not reconstruct legacy acceptances from today's decisions or proofs.
  db.exec(`CREATE TABLE IF NOT EXISTS acceptance_checks (
    acceptanceId INTEGER PRIMARY KEY REFERENCES acceptances, snapshot TEXT NOT NULL
  ) STRICT`)
  const history = db.prepare(`SELECT a.*,c.snapshot FROM acceptances a LEFT JOIN acceptance_checks c ON c.acceptanceId=a.id
    WHERE a.taskId=? ORDER BY a.cycle`)
  return (taskId: number) => history.all(taskId).map(({ snapshot, ...record }) => ({ ...record,
    checks: snapshot ? JSON.parse(String(snapshot)) : undefined })) as unknown as Acceptance[]
}

type Start = (taskId: number, transferId: number, source: string, question: string, requestId: string, entryId: number, feedback?: import('./feedback.ts').FeedbackSelection) => {
  id: string; start: () => void
}

const continuation = Type.Object({ runId: Type.String(), requestId: Type.String({ pattern: '\\S' }), text: Type.String({ pattern: '\\S' }),
  transferId: Type.Integer(), workRevision: Type.Integer(), projectId: Type.Union([Type.Integer(), Type.Null()]), versions: Type.String() },
{ additionalProperties: false })

function startFrom(db: DatabaseSync, taskId: number, runId: string | null, entryId: number) {
  db.prepare('UPDATE board SET previousRevision=(SELECT workRevision FROM tasks WHERE id=?) WHERE id=?').run(taskId, entryId)
  db.prepare(`UPDATE tasks SET closedAt=NULL,completionRunId=NULL,acceptedAt=NULL,acceptedRunId=NULL,
    archivedAt=NULL,startingRunId=?,workRevision=? WHERE id=?`).run(runId, entryId, taskId)
}

export function mountAfterAcceptance(app: Express, db: DatabaseSync, transaction: <T>(write: () => T) => T,
  versions: (taskId: number) => string, schedule: Start) {
  function continueTask(taskId: number, body: Static<typeof continuation>, feedback?: import('./feedback.ts').FeedbackSelection) {
      const { runId, requestId, text, transferId, projectId, workRevision } = body
      const stamp = JSON.stringify([runId, text, transferId, projectId, workRevision, body.versions, ...feedback ? [feedback] : []])
      const previous = db.prepare(`SELECT r.id,b.continuation FROM runs r LEFT JOIN board b ON b.taskId=r.taskId AND b.requestId=r.requestId
        WHERE r.taskId=? AND r.requestId=?`).get(taskId, requestId)
      if (previous) {
        if (previous.continuation !== stamp) throw Error('该请求已提交，操作或内容不同')
        return { id: String(previous.id) }
      }
      const selected = db.prepare(`SELECT 1 FROM tasks t JOIN deliveries d ON d.taskId=t.id
        WHERE t.id=? AND d.id=? AND d.rejectedAt IS NULL AND t.projectId IS ? AND t.workRevision=?
          AND t.canceledAt IS NULL AND t.closedAt IS NOT NULL`).get(taskId, runId, projectId, workRevision)
      if (!selected || versions(taskId) !== body.versions) return
      const entryId = Number(db.prepare(`INSERT INTO board(taskId,runId,author,kind,text,createdAt,requestId,continuation)
        VALUES (?,?,'我','decision',?,?,?,?)`).run(taskId, runId, `从指定交付继续：${text.trim()}`, new Date().toISOString(), requestId, stamp).lastInsertRowid)
      startFrom(db, taskId, runId, entryId)
      if (!canReview(db, taskId)) throw Error('仍有待处理的执行或问题')
      return schedule(taskId, transferId, runId, text.trim(), requestId, entryId, feedback)
  }
  app.post('/api/tasks/:id/continue', (req, res) => {
    const taskId = Number(req.params.id)
    if (!Value.Check(continuation, req.body)) return res.status(400).send('请核对起点、要求和负责人')
    const result = transaction(() => continueTask(taskId, req.body))
    if (!result) return res.status(409).send('工作、交付或要求已变化，请重新核对')
    if ('start' in result) result.start()
    res.json({ id: result.id })
  })
  app.post('/api/tasks/:id/after-accept', (req, res) => {
    const taskId = Number(req.params.id)
    const { action, acceptanceId, requestId, text = '', transferId, projectId } = req.body ?? {}
    const advance = action === 'continue'
    const fields = ['action', 'acceptanceId', 'requestId', 'text', ...advance ? ['transferId', 'projectId'] : []]
    if (!['note', 'reopen', 'continue'].includes(action) || !Number.isSafeInteger(acceptanceId) ||
        typeof requestId !== 'string' || !requestId.trim() || typeof text !== 'string' ||
        (action === 'reopen' ? !!text : !text.trim()) || Object.keys(req.body).some(k => !fields.includes(k)) ||
        (advance && (!Number.isSafeInteger(transferId) || (projectId !== null && !Number.isSafeInteger(projectId))))) {
      return res.status(400).send('请核对验收记录、操作与填写内容')
    }
    const kind = action === 'note' ? 'note' : 'decision'
    const message = action === 'note' ? `验收后补充意见：${text.trim()}` : advance ? `继续推进：${text.trim()}` : '重新打开工作'
    const result = transaction(() => {
      // The board entry doubles as the durable receipt, including after another acceptance or restart.
      const previous = db.prepare(`SELECT b.id,b.acceptanceId,b.kind,b.text,r.id AS runId,r.transferId,t.projectId FROM board b
        JOIN tasks t ON t.id=b.taskId LEFT JOIN runs r ON r.taskId=b.taskId AND r.requestId=b.requestId
        WHERE b.taskId=? AND b.requestId=?`).get(taskId, requestId)
      if (previous) {
        if (previous.acceptanceId !== acceptanceId || previous.kind !== kind || previous.text !== message ||
            (advance && (previous.transferId !== transferId || previous.projectId !== projectId))) throw Error('该请求已提交，操作或内容不同')
        return { entryId: previous.id, id: advance ? previous.runId : null }
      }
      if (advance && db.prepare('SELECT 1 FROM runs WHERE taskId=? AND requestId=?').get(taskId, requestId)) {
        throw Error('该请求已用于其他执行，请重新核对')
      }
      const current = db.prepare(`SELECT a.runId,t.projectId,a.revision,r.revision AS sourceRevision FROM tasks t
        JOIN acceptances a ON a.taskId=t.id LEFT JOIN runs r ON r.id=a.runId AND r.taskId=t.id
        WHERE t.id=? AND a.id=? AND t.canceledAt IS NULL AND t.acceptedAt=a.acceptedAt AND t.acceptedRunId IS a.runId`).get(taskId, acceptanceId)
      if (!current) return
      const entryId = Number(db.prepare(`INSERT INTO board(taskId,requestId,kind,author,text,createdAt,runId,acceptanceId)
        VALUES (?,?,?,'我',?,?,?,?)`).run(taskId, requestId, kind, message, new Date().toISOString(), current.runId, acceptanceId).lastInsertRowid)
      if (action !== 'note') startFrom(db, taskId, current.runId as string | null, entryId)
      if (!advance) return { entryId, id: null }
      if (projectId !== current.projectId || !current.runId || current.sourceRevision !== current.revision ||
          (current.revision && !projectId) || !canReview(db, taskId)) throw Error('请核对项目、工作状态和原交付')
      if (!db.prepare('SELECT 1 FROM deliveries WHERE taskId=? AND id=? AND rejectedAt IS NULL').get(taskId, current.runId)) {
        throw Error('原交付缺失、已退回或仍有缺口，不能作为完整起点')
      }
      const job = schedule(taskId, transferId, String(current.runId), text.trim(), requestId, entryId)
      return { entryId, id: job.id, start: job.start }
    })
    if (!result) return res.status(409).send('验收状态已变化，请刷新后核对')
    result.start?.()
    res.json({ entryId: result.entryId, id: result.id })
  })
  return continueTask
}
