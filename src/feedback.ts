import type { DatabaseSync } from 'node:sqlite'
import type { FeedbackAttempt, OverallDelivery } from './model.ts'

type Response = NonNullable<FeedbackAttempt['response']>
export interface FeedbackWork {
  attempt: FeedbackAttempt
  original: string
  originalTree?: string
  checkpointEvidence?: string
  changedTree?: string
  report?: { response: Response; output: string }
}
export interface FeedbackCheck {
  result?: { matches: boolean; evidence: string }
}

export function feedbackRecords(db: DatabaseSync) {
  // A follow-up in historical data is not proof that the user submitted formal feedback.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name='feedback'").get()) {
    db.exec(`BEGIN;
      ALTER TABLE runs ADD COLUMN feedback TEXT;
      DROP VIEW deliveries;
      CREATE VIEW deliveries AS SELECT * FROM runs WHERE status='succeeded' AND parentRunId IS NULL
        AND nextStep IS NULL AND NOT EXISTS (SELECT 1 FROM board WHERE runId=runs.id AND kind='question')
        AND (feedback IS NULL OR json_extract(feedback,'$.response') IS NOT NULL);
      COMMIT;`)
  }
  const save = db.prepare('UPDATE runs SET feedback=? WHERE id=?')
  function record(runId: string, attempt: FeedbackAttempt) {
    save.run(JSON.stringify(attempt), runId)
  }
  function start(id: string, { owner, ownerAgentId }: Pick<FeedbackAttempt, 'owner' | 'ownerAgentId'>, feedbackId = id): FeedbackWork {
    const attempt = { id: feedbackId, owner, ownerAgentId }
    record(id, attempt)
    const original = db.prepare(`SELECT s.output,json_extract(v.data,'$.tree') AS tree FROM runs r
      JOIN runs s ON s.id=r.sourceRunId LEFT JOIN revisions v ON v.runId=s.id WHERE r.id=?`).get(id)!
    return { attempt, original: String(original.output), originalTree: original.tree ? String(original.tree) : undefined }
  }
  // Only shared facts cross an ownership boundary. Never forward a Session, private prompt or mail.
  function history(taskId: number, feedbackId: string) {
    const attempts = db.prepare(`SELECT id,executor,status,promptDeliveryState,revision,
      json_extract(feedback,'$.owner') AS owner,json_extract(feedback,'$.gap') AS gap
      FROM runs WHERE taskId=? AND json_extract(feedback,'$.id')=? ORDER BY rowid`).all(taskId, feedbackId)
    return '\n正式意见仍待交付。历次处理（阶段快照不是交付，请核实后只处理剩余事项）：' + JSON.stringify(attempts)
  }
  function candidate(work: FeedbackWork) {
    if (work.changedTree) return { kind: 'revision' as const, evidence: `相对所读版本有实际修改，交回树 ${work.changedTree}` +
      (work.checkpointEvidence ? `；阶段快照复核：${work.checkpointEvidence}` : '') }
    return work.report?.response
  }
  function finish(id: string, work: FeedbackWork, overall?: OverallDelivery) {
    const { attempt, report, changedTree } = work
    let response = candidate(work)
    // A child reply isn't an overall handback. Keep the parent's own conclusion and its evidence.
    const evidence = overall?.checks.map(c => c.evidence).filter(Boolean).join('；')
    if (overall?.gaps.length && !report) attempt.gap = overall.gaps.join('；')
    if (!response && evidence) {
      const output = String(db.prepare('SELECT output FROM runs WHERE id=?').get(id)!.output).trim()
      if (output && output !== work.original.trim()) response = { kind: 'report', evidence }
    }
    if (report && !changedTree) db.prepare('UPDATE runs SET output=? WHERE id=?').run(report.output, id)
    if (response && !attempt.gap) attempt.response = response
    record(id, attempt)
  }
  return { start, record, candidate, finish, history }
}
