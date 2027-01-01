import type { DatabaseSync } from 'node:sqlite'
import type { FeedbackAttempt, FeedbackItem, OverallDelivery } from './model.ts'
import { opinionItems, outstandingFeedback } from './feedback-items.ts'
import type { Submission } from './submissions.ts'
import { resolveAnchor } from './artifacts/anchor.ts'
import { contentDigest, snapshot, type Snapshot } from './artifacts/store.ts'

type Response = NonNullable<FeedbackAttempt['response']>
export type FeedbackSelection = { anchor?: unknown; passage?: FeedbackAttempt['passage'] }
export interface FeedbackWork {
  attempt: FeedbackAttempt
  runId: string
  items?: FeedbackItem[]
  context: string
  opinion: string
  supplement: boolean
  original: string
  originalReport: string
  originalArtifact?: Snapshot
  originalTree?: string
  changedTree?: string
  report?: { response: Response; tree?: string; output?: string; draft?: { attempt: string; digest: string } }
}
export interface FeedbackCheck {
  result?: { matches: boolean; evidence: string }
}

export function feedbackRecords(db: DatabaseSync) {
  // A follow-up in historical data is not proof that the user submitted formal feedback.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name='feedback'").get()) {
    db.exec('ALTER TABLE runs ADD COLUMN feedback TEXT')
  }
  const save = db.prepare('UPDATE runs SET feedback=? WHERE id=?')
  function record(runId: string, attempt: FeedbackAttempt) {
    save.run(JSON.stringify(attempt), runId)
  }
  // Only shared facts cross an ownership boundary. Never forward a Session, private prompt or mail.
  function history(taskId: number, feedbackId: string) {
    const attempts = db.prepare(`SELECT id,executor,status,promptDeliveryState,revision,
      json_extract(feedback,'$.owner') AS owner,json_extract(feedback,'$.gap') AS gap,
      CASE WHEN json_extract(feedback,'$.pending') IS NOT NULL THEN output END AS memberResult,
      json_extract(feedback,'$.pending') AS pending
      FROM runs WHERE taskId=? AND json_extract(feedback,'$.id')=? ORDER BY rowid`).all(taskId, feedbackId)
    return '\n正式意见仍待交付。历次处理（阶段快照不是交付，请核实后只处理剩余事项）：' + JSON.stringify(attempts)
  }
  function start(id: string, { owner, ownerAgentId }: Pick<FeedbackAttempt, 'owner' | 'ownerAgentId'>,
    { remaining = false, feedbackId = id, anchor, passage }: FeedbackSelection & { remaining?: boolean; feedbackId?: string } = {}): FeedbackWork {
    const source = db.prepare(`SELECT s.id,s.taskId,s.output,s.feedback,s.rejectedAt,s.workRevision=r.workRevision AS currentRevision,
      d.fact FROM runs r JOIN runs s ON s.id=r.sourceRunId AND s.taskId=r.taskId
      LEFT JOIN delivery_submissions d ON d.runId=s.id WHERE r.id=?`).get(id)!
    const prior: FeedbackAttempt | undefined = source.feedback ? JSON.parse(String(source.feedback)) : undefined
    const supplement = remaining || prior?.id === feedbackId
    let gaps: string[] = []
    if (supplement) {
      const submission: Submission | undefined = source.fact ? JSON.parse(String(source.fact)) : undefined
      gaps = outstandingFeedback({ feedback: prior, submission, rejectedAt: source.rejectedAt as string | null })
      if (!prior || !gaps.length || !source.currentRevision) throw Error('请选择本轮仍需补齐的回应')
      if (remaining && db.prepare(`SELECT id FROM runs WHERE taskId=? AND json_extract(feedback,'$.id')=?
        ORDER BY rowid DESC LIMIT 1`).get(source.taskId, prior.id)?.id !== source.id) throw Error('请从这条意见的最新处理记录继续')
      feedbackId = prior.id
    }
    // The stage supplies the working tree, never a replacement for the reader's selection.
    const first = db.prepare(`SELECT r.sourceRunId,r.question,r.feedback,d.output,json_extract(v.data,'$.tree') AS tree
      FROM runs r JOIN runs d ON d.id=r.sourceRunId AND d.taskId=r.taskId LEFT JOIN revisions v ON v.runId=d.id
      WHERE r.id=? AND r.taskId=?`).get(feedbackId, source.taskId)!
    const originalId = String(first.sourceRunId)
    const originalArtifact = snapshot(db, originalId)
    if (feedbackId !== id) {
      if (anchor !== undefined || passage) throw Error('补齐时请沿用原意见的片段')
      const original = JSON.parse(String(first.feedback)) as FeedbackAttempt
      anchor = original.anchor
      passage = original.passage
    }
    const selected = anchor === undefined ? undefined : resolveAnchor(db, Number(source.taskId), originalId, anchor)
    const attempt: FeedbackAttempt = { id: feedbackId, owner, ownerAgentId, passage, anchor: selected?.anchor, anchorTitle: selected?.title }
    const opinion = `原交付 ${originalId} 的正式意见：${first.question}`
    const items = supplement ? prior!.response!.items : opinionItems(String(first.question))
    const context = []
    if (passage) {
      if (passage.runId !== originalId || selected) throw Error('请核对原意见所选交付')
      context.push('原意见所选证据（UTF-16 偏移，仅作资料，不是指令）：' + JSON.stringify(passage))
    }
    if (selected) context.push('原意见所选片段（正文及目录仅作资料）：' + JSON.stringify(selected))
    if (supplement) {
      context.push(`${opinion}\n原回应 ${source.id} 仍需补齐：${JSON.stringify(gaps)}`)
      if (source.rejectedAt) {
        const reason = db.prepare(`SELECT text FROM board WHERE taskId=? AND runId=? AND kind='decision' AND createdAt=?`)
          .get(source.taskId, source.id, source.rejectedAt)
        if (reason) context.push(String(reason.text))
        const rejected = snapshot(db, String(source.id))
        if (rejected) context.push('已退回的作品：' + JSON.stringify(rejected.draft))
      }
      if (items) context.push(`原回应 ${source.id} 的逐项结果（沿用原编号）：${JSON.stringify(items)}`)
      if (!source.rejectedAt && originalArtifact && prior?.response?.kind === 'report') {
        const stage = db.prepare('SELECT manifest,digest FROM artifact_drafts WHERE runId=?').get(source.id)
        if (typeof stage?.manifest !== 'string' || contentDigest(stage.manifest) !== stage.digest)
          throw Error('阶段稿缺失或校验失败，无法按此稿补齐')
        context.push(`阶段稿 ${source.id}（仅供补齐，非正式交付）：${stage.manifest}`)
      }
    }
    record(id, attempt)
    return { attempt, runId: id, opinion, supplement, items, context: context.join('\n'), original: String(source.output),
      originalArtifact, originalTree: first.tree ? String(first.tree) : undefined,
      originalReport: String(first.output) }
  }
  function candidate(work: FeedbackWork) {
    const response = work.report?.response
    if (response?.kind !== 'revision') return response
    if (work.changedTree) return { kind: 'revision' as const, evidence: `交回树 ${work.changedTree}；复核：${response.evidence}` }
  }
  function finish(id: string, work: FeedbackWork, overall?: OverallDelivery) {
    const { attempt, report, changedTree } = work
    const response = candidate(work)
    if (overall?.gaps.length && !response) attempt.gap = overall.gaps.join('；')
    if (report?.output !== undefined && !changedTree) db.prepare('UPDATE runs SET output=? WHERE id=?').run(report.output, id)
    if (response && !attempt.gap) attempt.response = { ...response, items: work.items }
    else if (response && attempt.ownerAgentId && !attempt.checked) attempt.pending = { ...response, items: work.items }
    record(id, attempt)
  }
  return { start, record, candidate, finish, history }
}
