import { execFileSync } from 'node:child_process'
import type { DatabaseSync } from 'node:sqlite'
import type { CandidatePreview, OverallDelivery, Revision } from './model.ts'
import { MergeConflict, prepareMerge } from './release-merge.ts'
import { sourceVersion } from './service-version.ts'
import { candidateRevision } from './versions.ts'

// Resolve the handback, not the parent's latest integration or current adoptions.
export function releaseCandidate(db: DatabaseSync, taskId: number, runId: string) {
  const row = db.prepare(`SELECT o.basis,t.projectId,d.revision FROM overall_deliveries o
    JOIN deliveries d ON d.id=o.runId JOIN tasks t ON t.id=d.taskId WHERE t.id=? AND d.id=?`).get(taskId,runId)
  if (!row) return
  const basis: OverallDelivery = JSON.parse(String(row.basis))
  if (!basis.candidateId) return
  const { candidate, revision } = candidateRevision(db,taskId,basis.candidateId,Number(row.projectId))
  if (revision.tree !== row.revision) throw Error('候选与交付版本不一致，请重新核对。')
  if (basis.gaps.length || candidate.problem || candidate.verification?.code !== 0) throw Error('整体候选仍有缺口，请先补齐依据并通过联调。')
  return { revision, command: candidate.verification.command }
}

export function releaseHead(project: string) {
  return execFileSync('git',['rev-parse','--verify','HEAD'],{ cwd:project, encoding:'utf8', windowsHide:true }).trim()
}

export async function previewCandidate(project: string, dir: string, revision: Revision): Promise<CandidatePreview> {
  const head = releaseHead(project)
  try {
    const merge = await prepareMerge(project,dir,revision)
    return { head, files:merge.files, target:sourceVersion(merge.merged) }
  } catch (error) {
    if (!(error instanceof MergeConflict)) throw error
    return { head, files:error.paths, conflict:error.message, target:'conflict' }
  }
}
