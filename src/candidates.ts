import type { DatabaseSync } from 'node:sqlite'
import type { Express } from 'express'
import type { Candidate, Revision } from './model.ts'
import { selectResource } from './project-resources.ts'
import { openWorkspace } from './development.ts'
import type { mountAdoptions } from './adoptions.ts'
import { isAdopted } from './adoption-state.ts'
import { compose, type CandidateInput } from './candidate-git.ts'
import { candidateRevision, candidateSnapshot, codeDelivery, initialRevision } from './versions.ts'

type Input = CandidateInput & { taskId: number; reviewIds: number[]; predecessor?: string; startCandidateId?: string }

function orderedInputs(inputs: Map<string, Input>, candidate: (id: string) => Candidate) {
  const ordered = new Set<Input>()
  let common: string | undefined
  function include(input: Input) {
    if (ordered.has(input)) return
    const { predecessor, revision } = input
    if (input.startCandidateId) {
      const prior = candidate(input.startCandidateId)
      if (prior.tree !== revision.base) throw Error('候选起点不匹配')
      for (const source of prior.inputs) {
        const selected = inputs.get(source.runId)
        const missing = source.paths.filter(path => !selected?.paths.includes(path))
        if (!selected || selected.revision.tree !== source.tree || missing.length) {
          throw Error(`候选 ${prior.id} 缺少前置交付 ${source.runId}：${missing.join('、')}，请复核采用范围`)
        }
        include(selected)
      }
    } else if (predecessor) {
      const prior = inputs.get(predecessor)
      const missing = prior?.revision.files.filter(path => !prior.paths.includes(path)) ?? []
      if (!prior || prior.revision.tree !== revision.base || missing.length) {
        throw Error(`缺少前置交付 ${predecessor} 的采用：${missing.join('、') || revision.base}。请核对起点或从选定范围的候选重新接续`)
      }
      include(prior)
    } else {
      common ??= revision.base
      if (common !== revision.base) throw Error(`无法核对共同起点：${common} 与 ${revision.base}，请从同一版本接续`)
    }
    ordered.add(input)
  }
  for (const input of inputs.values()) include(input)
  return [...ordered]
}

export function mountCandidates(app: Express, db: DatabaseSync, dir: string, basis: ReturnType<typeof mountAdoptions>['read']) {
  db.exec(`CREATE TABLE IF NOT EXISTS candidates (
    id TEXT PRIMARY KEY, taskId INTEGER NOT NULL REFERENCES tasks, projectId INTEGER NOT NULL REFERENCES projects,
    cwd TEXT NOT NULL, summary TEXT NOT NULL, patch TEXT
  ) STRICT; CREATE INDEX IF NOT EXISTS candidates_by_task ON candidates(taskId)`)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('tasks') WHERE name='startCandidateId'").get()) {
    db.exec('ALTER TABLE tasks ADD COLUMN startCandidateId TEXT REFERENCES candidates')
  }
  for (const field of ['resourceId', 'resourceRevision']) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('candidates') WHERE name=?").get(field)) {
      db.exec(`ALTER TABLE candidates ADD COLUMN ${field} INTEGER`)
    }
  }
  db.exec(`CREATE VIEW IF NOT EXISTS candidate_sources AS SELECT c.* FROM candidates c JOIN project_resources r
    ON r.id=c.resourceId AND r.revision=c.resourceRevision AND r.projectId=c.projectId AND r.path=c.cwd AND r.removed=0`)
  const history = db.prepare(`SELECT c.summary,s.id FROM candidates c JOIN tasks t ON t.id=c.taskId AND t.projectId=c.projectId
    LEFT JOIN candidate_sources s ON s.id=c.id WHERE t.id=? ORDER BY c.rowid DESC`)
  function list(id: number): Candidate[] {
    return history.all(id).map(row => ({ ...JSON.parse(String(row.summary)), historical: row.id === null || undefined }))
  }
  // A scheduled step forks a new private history, including for subsequent revisions of that step.
  const stepStart = db.prepare(`SELECT json_extract(i.value,'$.matched.id') AS runId
    FROM dependency_runs c JOIN task_dependencies p ON p.id=c.planId, json_each(p.plan,'$.inputs') i
    WHERE c.runId=? AND json_extract(i.value,'$.kind')='version'`)
  const parentStart = db.prepare(`SELECT json_extract(o.basis,'$.candidateId') AS candidateId
    FROM overall_deliveries o JOIN deliveries d ON d.id=o.runId WHERE d.taskId=? AND d.id=? AND d.revision=?`)
  async function integrate(id: number, command?: string, signal?: AbortSignal) {
    if (command !== undefined && typeof command !== 'string') throw Error('请填写联调命令')
    const task = db.prepare('SELECT projectId,workRevision FROM tasks WHERE id=? AND closedAt IS NULL AND canceledAt IS NULL').get(id)
    if (!task?.projectId) throw Error('请选择进行中的项目工作')
    const resource = selectResource(db, Number(task.projectId))
    if (!resource) throw Error('项目尚未接入资源，不能合成代码候选')
    const inputs = new Map<string, Input>()
    const { items, requirements, reviewIds, reviews } = basis(id)
    for (const r of reviews) {
      if (!reviewIds.includes(r.id) || !isAdopted(r) || !r.revision || !r.paths.length) continue
      const { runId } = r
      const revision = codeDelivery(db, Number(task.projectId), { taskId: r.childTaskId, runId, tree: r.revision })
      const existing = inputs.get(runId)
      const paths = [...new Set([...(existing?.paths ?? []), ...r.paths])]
      const child = db.prepare('SELECT * FROM tasks WHERE id=?').get(r.childTaskId)!
      const pinned = child.startRoot === revision.root && initialRevision(db, child)
      const source = pinned ? child.startRunId : stepStart.get(revision.root)?.runId
      const predecessor = source ? String(source) : undefined
      const fromCandidate = predecessor ? parentStart.get(id, predecessor, revision.base)?.candidateId : pinned && child.startCandidateId
      const startCandidateId = fromCandidate ? String(fromCandidate) : undefined
      inputs.set(runId, { runId, revision, paths, predecessor, startCandidateId, taskId: r.childTaskId, reviewIds: [...existing?.reviewIds ?? [], r.id] })
    }
    if (!inputs.size) throw Error('尚未采用子交付的变更文件')
    const candidate: Candidate = { id: crypto.randomUUID(), workRevision: Number(task.workRevision), createdAt: new Date().toISOString(),
      items, requirements, reviewIds, inputs: [] }
    let ordered = [...inputs.values()]
    let result: Revision | undefined
    try {
      ordered = orderedInputs(inputs, key => candidateRevision(db, id, key, Number(task.projectId)).candidate)
      result = await compose(dir, candidate.id, ordered)
      candidate.tree = result.tree
      candidate.base = result.base
      candidate.files = result.files
      if (command?.trim()) {
        // Throw this workspace away, including generated test files. Never snapshot after verification.
        selectResource(db, Number(task.projectId), resource)
        const workspace = await openWorkspace(dir, candidate.id, resource.path, result)
        try {
          const { code, text } = await workspace.command(command, signal)
          candidate.verification = { command, code, output: text }
        } finally { await workspace.close() }
      }
    } catch (error) {
      candidate.problem = (error as Error).message
    }
    candidate.inputs = ordered.map(({ revision, ...input }) => ({ ...input, base: revision.base, tree: revision.tree }))
    selectResource(db, Number(task.projectId), resource)
    db.prepare(`INSERT INTO candidates(id,taskId,projectId,cwd,summary,patch,resourceId,resourceRevision)
      VALUES (?,?,?,?,?,?,?,?)`).run(candidate.id, id, task.projectId, resource.path,
      JSON.stringify(candidate), result?.patch ?? null, resource.id, resource.revision)
    return { ...candidate, ...result }
  }
  app.post('/api/tasks/:id/candidates', async (req, res) => {
    res.json(await integrate(Number(req.params.id), req.body.command))
  })
  app.get('/api/tasks/:id/candidates/:key', (req, res) => {
    const id = Number(req.params.id)
    const task = db.prepare('SELECT projectId FROM tasks WHERE id=?').get(id)
    res.json(candidateSnapshot(db, id, req.params.key, Number(task?.projectId)).revision)
  })
  return { list, integrate }
}
