import type { DatabaseSync } from 'node:sqlite'
import type { FeedbackAttempt, FeedbackItem, OverallDelivery } from './model.ts'
import { opinionItems, remainingItems } from './feedback-items.ts'

type Response = NonNullable<FeedbackAttempt['response']>
export interface FeedbackWork {
  attempt: FeedbackAttempt
  runId: string
  items?: FeedbackItem[]
  stage?: string
  original: string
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
  function start(id: string, { owner, ownerAgentId }: Pick<FeedbackAttempt, 'owner' | 'ownerAgentId'>, remaining = false): FeedbackWork {
    const source = db.prepare(`SELECT s.id,s.output,s.feedback,r.question FROM runs r
      JOIN runs s ON s.id=r.sourceRunId WHERE r.id=?`).get(id)!
    const attempt = { id, owner, ownerAgentId }
    const work: FeedbackWork = { attempt, runId: id, original: String(source.output) }
    if (remaining) {
      // sourceRunId pins the working copy; feedback.id keeps the original submission across editions.
      const prior: FeedbackAttempt | undefined = source.feedback ? JSON.parse(String(source.feedback)) : undefined
      if (!prior || !remainingItems({ feedback: prior }).length) throw Error('请选择有剩余项的阶段交付')
      const first = db.prepare('SELECT sourceRunId,question FROM runs WHERE id=?').get(prior.id)!
      attempt.id = prior.id
      work.items = prior.response!.items
      work.stage = `原交付 ${first.sourceRunId} 的正式意见：${first.question}\n阶段交付 ${source.id} 的逐项结果（沿用原编号，只补剩余项）：${JSON.stringify(work.items)}`
    } else work.items = opinionItems(String(source.question))
    record(id, attempt)
    return work
  }
  function candidate(work: FeedbackWork) {
    if (work.changedTree) return { kind: 'revision' as const, evidence: `相对所读版本有实际修改，交回树 ${work.changedTree}` }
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
    if (response && !attempt.gap) attempt.response = { ...response, items: work.items }
    record(id, attempt)
  }
  return { start, record, candidate, finish }
}
