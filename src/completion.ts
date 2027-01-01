import type { DatabaseSync } from 'node:sqlite'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { WorkContext } from './run-context.ts'
import type { Submission } from './submissions.ts'
import { stillResponsible } from './control-host.ts'

export interface Completion {
  runId: string; submissionId: string; transferId: number; agentId: number
  versions: string; conclusion: string; completedAt: string
}

export function installCompletion(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('board') WHERE name='continuation'").get())
    db.exec('ALTER TABLE board ADD COLUMN continuation TEXT')
  if (!db.prepare("SELECT 1 FROM pragma_table_info('board') WHERE name='previousRevision'").get())
    db.exec('ALTER TABLE board ADD COLUMN previousRevision INTEGER')
  if (db.prepare("SELECT 1 FROM pragma_table_info('tasks') WHERE name='workRevision'").get()) return
  db.exec(`ALTER TABLE tasks ADD COLUMN workRevision INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE tasks ADD COLUMN startingRunId TEXT REFERENCES runs;
    ALTER TABLE tasks ADD COLUMN completionRunId TEXT REFERENCES runs;
    ALTER TABLE tasks ADD COLUMN closedAt TEXT;
    ALTER TABLE runs ADD COLUMN workRevision INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE runs ADD COLUMN completion TEXT CHECK(json_valid(completion) OR completion IS NULL);
    UPDATE tasks SET closedAt=acceptedAt WHERE acceptedAt IS NOT NULL;
    UPDATE tasks SET startingRunId=(SELECT runId FROM acceptances WHERE taskId=tasks.id AND cycle=tasks.cycle-1) WHERE cycle>0;
    UPDATE tasks SET workRevision=cycle WHERE cycle>0;
    UPDATE runs SET workRevision=cycle WHERE cycle>0;`)
}

export function completionTool(db: DatabaseSync, work: WorkContext) {
  return defineTool({
    name: 'complete_task', label: '负责人确认完成', executionMode: 'sequential',
    description: '仅在已用 submit_delivery 或 deliver_feedback 交回本次完整成果、核对全部现行要求和未结事项后调用。写明整体结论与依据。结束时按原件复核，不代替人的选择、验收或上线。',
    parameters: Type.Object({ conclusion: Type.String({ pattern: '\\S' }) }),
    async execute(_, { conclusion }) {
      if (!work.owner || !stillResponsible(db, work.owner)) throw Error('当前责任已变化')
      if ((!work.submission && !work.feedback?.report && !work.feedback?.checkpointEvidence) || work.submission?.gaps.length)
        throw Error('请先交回本次完整成果，阶段稿不能完成')
      work.completion = { conclusion, submission: work.submission, report: work.feedback?.report }
      return { content: [{ type: 'text', text: '已记录核对结论，封存后按现行要求和未结事项复核。' }], details: undefined }
    },
  })
}

// A new starting point does not cancel a promise to respond to an earlier delivery.
export function owesFeedback(db: DatabaseSync, taskId: number) {
  return !!db.prepare(`SELECT 1 FROM runs f WHERE f.taskId=? AND f.feedback IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.taskId=f.taskId AND d.rejectedAt IS NULL
      AND json_extract(d.feedback,'$.id')=json_extract(f.feedback,'$.id') AND json_extract(d.feedback,'$.response') IS NOT NULL)
    LIMIT 1`).get(taskId)
}

export function finishCommitment(db: DatabaseSync, runId: string, work: WorkContext, versions: string) {
  const { owner, completion } = work
  if (!completion || !owner || completion.submission !== work.submission || completion.report !== work.feedback?.report) return
  if (!stillResponsible(db, owner)) throw Error('负责人已变更，原完成判断失效')
  if (owesFeedback(db, owner.taskId)) return
  const row = db.prepare(`SELECT s.fact FROM delivery_submissions s JOIN runs r ON r.id=s.runId JOIN tasks t ON t.id=r.taskId
    WHERE r.id=? AND t.id=? AND r.agentId=? AND r.transferId=? AND r.ownerChangeId=r.transferId
    AND r.workRevision=t.workRevision AND r.parentRunId IS NULL AND r.revokedAt IS NULL AND r.rejectedAt IS NULL
    AND r.status='succeeded' AND s.kind='formal' AND t.closedAt IS NULL
    AND NOT EXISTS (SELECT 1 FROM pending_questions WHERE taskId=t.id)
    AND NOT EXISTS (SELECT 1 FROM pending_rounds WHERE taskId=t.id)
    AND NOT EXISTS (SELECT 1 FROM runs WHERE taskId=t.id AND status='running')
    AND NOT EXISTS (SELECT 1 FROM separate_acceptance WHERE taskId=t.id AND workRevision=t.workRevision)
    AND NOT EXISTS (SELECT 1 FROM task_dependencies p WHERE p.runId IS NULL AND json_extract(p.plan,'$.withdrawn') IS NULL
      AND (p.organizer=t.id OR json_extract(p.plan,'$.target')=t.id OR EXISTS (
        SELECT 1 FROM json_each(p.plan,'$.inputs') i WHERE json_extract(i.value,'$.source')=t.id
          AND json_extract(i.value,'$.kind')='acceptance' AND json_type(i.value,'$.matched') IS NULL)))`)
    .get(runId, owner.taskId, owner.agentId, owner.transferId)
  if (!row) return
  const submission: Submission = JSON.parse(String(row.fact))
  if (submission.taskRevision !== versions || submission.ownerChangeId !== owner.transferId || !submission.verification.length) return
  const fact: Completion = { runId, submissionId: submission.id, transferId: owner.transferId, agentId: owner.agentId,
    versions, conclusion: completion.conclusion, completedAt: new Date().toISOString() }
  db.prepare('UPDATE runs SET completion=? WHERE id=?').run(JSON.stringify(fact), runId)
  db.prepare('UPDATE tasks SET completionRunId=?,closedAt=? WHERE id=?').run(runId, fact.completedAt, owner.taskId)
}
