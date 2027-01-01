import type { DatabaseSync } from 'node:sqlite'
import { isSqliteBusy } from './sqlite-lock.ts'

export type WorkWait = 'round' | 'branch' | 'dependency' | 'workflow' | 'answer'
type Request = { id: number; scope: number; arrangement: string; generation: number } & (
  | { kind: WorkWait; runId: string }
  | { kind: 'mail'; mailId: number }
)
type Start = () => void

// A ready Run is reserved, not dispatched. Its private inputs stay on the Run.
export function installContinuations(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS continuations (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, scope INTEGER NOT NULL,
    arrangement TEXT NOT NULL, generation INTEGER NOT NULL,
    runId TEXT UNIQUE REFERENCES runs, mailId INTEGER UNIQUE REFERENCES mail,
    state TEXT NOT NULL DEFAULT 'ready' CHECK(state IN ('ready','claimed','held','withdrawn')),
    claimedAt TEXT, UNIQUE(kind,scope,arrangement,generation),
    CHECK((kind='mail' AND mailId IS NOT NULL AND runId IS NULL) OR
          (kind<>'mail' AND runId IS NOT NULL AND mailId IS NULL))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS continuation_ready ON continuations(id) WHERE state='ready';`)
  db.prepare(`UPDATE continuations SET state='held' WHERE state='claimed'
    AND runId IN (SELECT id FROM runs WHERE status IN ('running','interrupted'))`).run()
  db.prepare(`UPDATE runs SET status='interrupted',endedAt=? WHERE status='running'
    AND NOT EXISTS (SELECT 1 FROM continuations c WHERE c.runId=runs.id AND c.state='ready')`)
    .run(new Date().toISOString())
}

export function continuations(db: DatabaseSync, transaction: <T>(write: () => T) => T,
  paused: () => boolean, prepare: (request: Request) => Start) {
  // An old Run already bound to a wait has no proof that dispatch did not happen.
  // Unbound waits remain discoverable by their original condition checks.
  db.exec(`INSERT INTO continuations(kind,scope,arrangement,generation,runId,state)
    SELECT CASE WHEN r.resumedFrom IS NOT NULL THEN 'round' WHEN r.replyTo IS NOT NULL THEN 'answer'
                WHEN d.id IS NOT NULL THEN 'dependency' WHEN w.taskId IS NOT NULL THEN 'workflow' ELSE 'branch' END,
      r.taskId, coalesce(r.resumedFrom,r.replyTo,d.id,
        json_extract(w.state,'$.definition.steps[' || json_extract(w.state,'$.cursor') || '].id'),r.id),
      CASE WHEN r.replyTo IS NULL AND w.taskId IS NOT NULL THEN json_extract(w.state,'$.revision') ELSE 1 END,
      r.id,'held'
    FROM runs r LEFT JOIN task_dependencies d ON d.runId=r.id
      LEFT JOIN workflow_tasks w ON w.taskId=r.taskId AND json_extract(w.state,'$.runId')=r.id
    WHERE r.status='interrupted' AND (r.resumedFrom IS NOT NULL OR r.replyTo IS NOT NULL OR d.id IS NOT NULL
      OR w.taskId IS NOT NULL OR (r.parentRunId IS NOT NULL AND r.assignment IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM continuations c WHERE c.runId=r.id)
    ON CONFLICT DO NOTHING`)
  const insert = db.prepare(`INSERT INTO continuations(kind,scope,arrangement,generation,runId,mailId)
    VALUES (?,?,?,?,?,?) ON CONFLICT(mailId) DO NOTHING`)
  const ready = db.prepare("SELECT * FROM continuations WHERE state='ready' ORDER BY id")
  const claim = db.prepare("UPDATE continuations SET state='claimed',claimedAt=? WHERE id=? AND state='ready'")
  function drain() {
    if (paused()) return
    for (const row of ready.all()) {
      const request = row as unknown as Request
      let start: Start | undefined
      try {
        start = transaction(() => {
          if (claim.run(new Date().toISOString(), request.id).changes) return prepare(request)
        })
      } catch (error) {
        if (isSqliteBusy(error)) return
        const reason = error instanceof Error ? error.message : String(error)
        transaction(() => {
          if (!db.prepare("UPDATE continuations SET state='withdrawn' WHERE id=? AND state='ready'").run(request.id).changes) return
          if (request.kind === 'mail') {
            db.prepare("UPDATE mail SET status='failed',error=? WHERE id=? AND status='queued'").run(reason, request.mailId)
          } else {
            db.prepare(`UPDATE runs SET status='stopped',error=?,endedAt=?,intent=json_remove(intent,'$.pending')
              WHERE id=? AND status='running'`)
              .run(reason, new Date().toISOString(), request.runId)
          }
        })
      }
      start?.()
    }
  }
  function stopMail(id: number) {
    if (!db.prepare("UPDATE continuations SET state='withdrawn' WHERE mailId=? AND state='ready'").run(id).changes) return false
    db.prepare("UPDATE mail SET status='stopped' WHERE id=? AND status='queued'").run(id)
    return true
  }
  return {
    drain, stopMail,
    stopRun(id: string) {
      if (!db.prepare("UPDATE continuations SET state='withdrawn' WHERE runId=? AND state='ready'").run(id).changes) return false
      db.prepare(`UPDATE runs SET status='stopped',endedAt=?,intent=json_remove(intent,'$.pending')
        WHERE id=? AND status='running'`).run(new Date().toISOString(), id)
      return true
    },
    stopRoundMail(runId: string) {
      for (const row of db.prepare("SELECT id FROM mail WHERE runId=? AND status='queued'").all(runId)) stopMail(Number(row.id))
    },
    work(kind: WorkWait, taskId: number, arrangement: string, generation: number, runId: string) {
      insert.run(kind, taskId, arrangement, generation, runId, null)
    },
    mail(topicId: number, mailId: number) {
      insert.run('mail', topicId, String(mailId), 1, null, mailId)
    },
  }
}
