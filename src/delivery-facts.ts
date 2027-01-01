import { isAdopted } from './adoption-state.ts'
import { remainingItems } from './feedback-items.ts'
import type { ChildReview, RunSummary, Task } from './model.ts'

export const questionFor = (task: Task, run: RunSummary) =>
  task.board.find(e => e.kind === 'question' && e.runId === run.id)
export const deliveries = (task: Task) => task.runs.filter(r => r.submission && r.agentId)

export const isStage = (run: Pick<RunSummary, 'overall' | 'documentGaps' | 'feedback' | 'submission'>) =>
  run.submission?.kind === 'stage' || !!(run.submission?.gaps?.length || run.overall?.gaps.length || run.documentGaps || remainingItems(run).length)

export function runningServiceFor(task: Task) {
  return task.runs.find(r => r.runningService)?.runningService
}

function adoptionRef({ id, parentTaskId, childTaskId, runId, decision }: ChildReview) {
  return { reviewId: id, parentTaskId, childTaskId, runId, decision }
}

// Runs arrive newest-started first. Concurrent work can finish in the opposite order.
export function deliveryFacts(task: Task, overall = task.overall) {
  const latest = deliveries(task).filter(r => !isStage(r)).reduce<RunSummary | undefined>((last, r) =>
    !last || (r.endedAt ?? '') > (last.endedAt ?? '') ? r : last, undefined)
  const adoptions = overall?.reviews.filter(r => overall.reviewIds.includes(r.id) && isAdopted(r) &&
    (!task.parentTaskId || r.childTaskId === task.id)).map(adoptionRef) ?? []
  return { cycle: task.cycle, workRevision: task.workRevision, startingRunId: task.startingRunId,
    completion: task.completion, latestDeliveryRunId: latest?.id ?? null, acceptedRunId: task.acceptedRunId,
    lastAcceptedRunId: task.acceptances?.at(-1)?.runId ?? null, adoptions }
}

// A later review can change today's choice, never the evidence used at delivery.
// Only identifiers and outcomes belong in a progress query, not reports or review notes.
export function runFacts(task: Task) {
  return [...task.runs, ...task.reviews].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).map(run => {
    const { id, cycle, agentId, executor, status, revision, parentRunId, startedAt, endedAt, rejectedAt, overall } = run
    const candidate = overall && task.candidates?.find(c => c.id === overall.candidateId)
    return { id, cycle, agentId, executor, status, revision, parentRunId, startedAt, endedAt, rejectedAt, deliveryCommit: run.deliveryCommit,
      submission: run.submission && { id: run.submission.id, kind: run.submission.kind, versions: run.submission.versions, gapCount: run.submission.gaps.length },
      releases: run.releases?.map(({ id, status, revision, rollbackId, service, relation, git, verification }) => ({
        id, status, revision, rollbackId, service, relation,
        git: git && { commit: git.commit, pushed: git.pushed, state: git.state },
        verification: verification && { candidateId: verification.candidateId, head: verification.head, target: verification.target, code: verification.code },
      })),
      overall: overall && { candidateId: overall.candidateId, tree: candidate?.tree, verificationCode: candidate?.verification?.code,
        reviewIds: overall.reviewIds, adoptions: task.overall?.reviews.filter(r => overall.reviewIds.includes(r.id) &&
          (r.decision === 'full' || r.decision === 'part')).map(adoptionRef) } }
  })
}
