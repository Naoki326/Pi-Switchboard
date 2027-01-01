import type { DatabaseSync } from 'node:sqlite'
import type { Express } from 'express'
import { fingerprint, type ActionJournal } from './run-actions.ts'
import type { mountCandidates } from './candidates.ts'
import { candidateRevision, revisionFor } from './versions.ts'
import type { Candidate, ChildReview, OverallCheck, OverallDelivery, RequirementVersion, ReviewInput } from './model.ts'
import type { requirements as taskRequirements } from './requirements.ts'
import { isAdopted, sameRequirements } from './adoption-state.ts'

function resolveRequirement(items: RequirementVersion[], input: { requirement: string; requirementId?: string }) {
  const matches = items.filter(i => i.text === input.requirement && (input.requirementId === undefined || input.requirementId === i.id))
  if (matches.length !== 1 || (!input.requirementId && /@[1-9]/.test(matches[0].id))) throw Error('请核对现行要求及其编号，重新选择对应要求')
  return matches[0].id
}

function reviewQuery(metadata = false) {
  const fields = metadata ? `r.id,r.parentTaskId,r.childTaskId,r.cycle,r.childCycle,r.runId,r.revision,
    r.decision,r.requirementId,r.reviewer,r.reviewerRunId,r.createdAt` : 'r.*'
  const revision = (alias: 'p' | 'c') => metadata ? `json_extract(:revisions,'$."'||${alias}.id||'"')` : `${alias}.workRevision`
  return `SELECT ${fields}, c.parentTaskId IS p.id AS attached, CASE
  WHEN c.parentTaskId IS NOT p.id THEN '已脱离父任务'
  WHEN d.rejectedAt IS NOT NULL ${metadata ? 'AND d.rejectedAt<=:at' : ''} THEN '原交付已退回'
  WHEN ${revision('c')}<>r.childRevision THEN '子任务已重开'
  WHEN ${revision('p')}<>r.workRevision THEN '父任务已重开'
  ELSE (SELECT ${metadata ? "'待补充'" : "'待补充：' || later.evidence"} FROM child_reviews later WHERE later.parentTaskId=r.parentTaskId
    ${metadata ? 'AND later.createdAt<=:at' : ''}
    AND later.runId=r.runId AND later.requirementId=r.requirementId AND later.id>r.id AND later.decision='supplement'
    ORDER BY later.id LIMIT 1)
  END AS needsReview FROM child_reviews r JOIN tasks c ON c.id=r.childTaskId JOIN tasks p ON p.id=r.parentTaskId
  JOIN runs d ON d.id=r.runId LEFT JOIN run_sources project ON project.id=p.projectId AND project.runId=d.id
  WHERE p.id=${metadata ? ':id' : '?'} AND c.projectId IS p.projectId AND d.cwd IS project.path
    ${metadata ? `AND c.parentTaskId=p.id AND c.id IN (SELECT CAST(key AS INTEGER) FROM json_each(:revisions))
      AND r.createdAt<=:at AND d.taskId=c.id` : ''} ORDER BY r.id`
}

function selectReviews(rows: Record<string, unknown>[], requirements: Set<string>) {
  const latest = new Map<string, number>()
  const reviews = rows.map(({ attached, ...row }) => {
    const r = decodeReview(row)
    if (!r.requirementId || !requirements.has(r.requirementId)) r.needsReview ??= '原要求已变化或版本待核实'
    else if (attached) latest.set(`${r.childTaskId}:${r.requirementId}`, r.id)
    return r
  })
  return { reviews, reviewIds: [...latest.values()] }
}

// A recorded requirement was valid when selected. Only an explicit later edit
// supersedes that version, even if it restores the original wording.
export function adoptionMetadata(db: DatabaseSync, id: number, tasks: Iterable<{ id: number; workRevision?: number }>, at: string) {
  const revisions = JSON.stringify(Object.fromEntries(Array.from(tasks, t => [t.id, t.workRevision])))
  const rows = db.prepare(reviewQuery(true)).all({ id, revisions, at })
  if (!rows.length) return []
  const keys = rows.map(r => String(r.requirementId).split('@')[0])
  const changed = db.prepare(`SELECT x.item,max(x.decision) AS decision FROM requirement_changes x
    JOIN board b ON b.id=x.decision WHERE x.item IN (SELECT value FROM json_each(?)) AND b.createdAt<=?
    GROUP BY x.item`).all(JSON.stringify(keys), at)
  const versions = new Map(changed.map(r => [String(r.item), r.decision]))
  const current = new Set(keys.map(key => key.startsWith('board:') ? key : `${key}@${versions.get(key) ?? 0}`))
  const { reviews, reviewIds } = selectReviews(rows, current)
  const selected = new Set(reviewIds)
  return reviews.filter(r => selected.has(r.id) && isAdopted(r))
}

function decodeReview(row: Record<string, unknown>): ChildReview {
  return { ...row, paths: row.paths === undefined ? [] : JSON.parse(String(row.paths)) } as ChildReview
}

export function mountAdoptions(app: Express, db: DatabaseSync, current: ReturnType<typeof taskRequirements>['current']) {
  db.exec(`CREATE TABLE IF NOT EXISTS child_reviews (
    id INTEGER PRIMARY KEY, parentTaskId INTEGER NOT NULL REFERENCES tasks, cycle INTEGER NOT NULL,
    childTaskId INTEGER NOT NULL REFERENCES tasks, childCycle INTEGER NOT NULL,
    runId TEXT NOT NULL REFERENCES runs, revision TEXT, requirement TEXT NOT NULL,
    decision TEXT NOT NULL, content TEXT NOT NULL, purpose TEXT NOT NULL, evidence TEXT NOT NULL, paths TEXT NOT NULL,
    reviewer TEXT NOT NULL, reviewerRunId TEXT REFERENCES runs, createdAt TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS reviews_by_parent ON child_reviews(parentTaskId);
  CREATE TABLE IF NOT EXISTS overall_deliveries (
    runId TEXT PRIMARY KEY REFERENCES runs, basis TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS separate_acceptance (
    taskId INTEGER NOT NULL REFERENCES tasks, cycle INTEGER NOT NULL, PRIMARY KEY(taskId,cycle)
  ) STRICT;`)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('child_reviews') WHERE name='requirementId'").get()) {
    db.exec('ALTER TABLE child_reviews ADD COLUMN requirementId TEXT')
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('child_reviews') WHERE name='workRevision'").get()) {
    db.exec(`BEGIN IMMEDIATE;
      ALTER TABLE child_reviews ADD COLUMN workRevision INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE child_reviews ADD COLUMN childRevision INTEGER NOT NULL DEFAULT 0;
      UPDATE child_reviews SET workRevision=cycle,childRevision=childCycle;
      ALTER TABLE separate_acceptance RENAME COLUMN cycle TO workRevision;
      COMMIT;`)
  }
  const parent = db.prepare(`SELECT t.*, (SELECT agentId FROM team_changes WHERE taskId=t.id AND kind='transfer'
    ORDER BY id DESC LIMIT 1) AS ownerId FROM tasks t WHERE id=?`)
  const children = db.prepare(`SELECT c.* FROM tasks c JOIN tasks p ON p.id=c.parentTaskId
    WHERE p.id=? AND c.projectId IS p.projectId ORDER BY c.id`)
  const history = db.prepare(reviewQuery())
  const saved = db.prepare('SELECT basis FROM overall_deliveries WHERE runId=?')
  const separate = db.prepare('SELECT 1 FROM separate_acceptance WHERE taskId=? AND workRevision=?')
  function requirements(id: number) {
    const task = current(id)
    // Explicit user decisions are evidence to check, not edits inferred from the latest discussion.
    const decisions = db.prepare(`SELECT id,text FROM board WHERE taskId=? AND kind='decision' AND requestId IS NOT NULL
      AND runId IS NULL AND acceptanceId IS NULL ORDER BY id`).all(id)
    return [...task.requirements.filter(i => i.text).map(i => ({ id: `${i.key}@${i.decision}`, text: i.text })),
      ...decisions.map(d => ({ id: `board:${d.id}`, text: String(d.text) }))]
  }
  function read(id: number) {
    const items = requirements(id)
    const selection = selectReviews(history.all(id), new Set(items.map(i => i.id)))
    return { items, requirements: items.map(i => i.text), ...selection }
  }
  function record(id: number, input: ReviewInput, reviewerRunId: string | null = null) {
    const task = parent.get(id)
    const reviewer = reviewerRunId && db.prepare('SELECT executor,agentId FROM runs WHERE id=? AND taskId=?').get(reviewerRunId, id)
    if (!task || task.ownerId !== (reviewer ? reviewer.agentId : null) || task.closedAt || task.canceledAt) throw Error('请由当前父任务负责人复核')
    const { runId, requirement, decision, content = '', purpose = '', evidence } = input
    const source = db.prepare(`SELECT d.id,d.revision,c.id AS childTaskId,c.workRevision,d.rejectedAt FROM deliveries d
      JOIN tasks c ON c.id=d.taskId JOIN tasks p ON p.id=c.parentTaskId LEFT JOIN run_sources project ON project.id=p.projectId AND project.runId=d.id
      WHERE p.id=? AND c.projectId IS p.projectId AND d.cwd IS project.path AND d.id=? AND d.agentId IS NOT NULL`).get(id, runId)
    if (!source) throw Error('请选择本项目下的子任务交付')
    const adopt = decision === 'full' || decision === 'part'
    const requirementId = resolveRequirement(requirements(id), input)
    if ((!adopt && decision !== 'replace' && decision !== 'supplement') ||
        typeof evidence !== 'string' || !evidence.trim() || typeof content !== 'string' || typeof purpose !== 'string' ||
        (adopt && (!content.trim() || !purpose.trim() || source.rejectedAt))) throw Error('请核对要求、所用内容、用途和依据，不能采用已退回的交付')
    const files = source.revision && adopt ? revisionFor(db, runId, Number(source.childTaskId))!.files : []
    const paths = decision === 'full' ? files : input.paths ?? []
    if (!Array.isArray(paths) || paths.some(path => !files.includes(path))) throw Error('请选择该交付实际变更的文件')
    const result = db.prepare(`INSERT INTO child_reviews(parentTaskId,cycle,childTaskId,childCycle,runId,revision,
      workRevision,childRevision,requirementId,requirement,decision,content,purpose,evidence,paths,reviewer,reviewerRunId,createdAt)
      VALUES (?,0,?,0,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, source.childTaskId, runId, source.revision, task.workRevision, source.workRevision, requirementId, requirement, decision,
        content.trim(), purpose.trim(), evidence.trim(), JSON.stringify(paths), reviewer ? reviewer.executor : '我', reviewerRunId, new Date().toISOString())
    return Number(result.lastInsertRowid)
  }
  app.post('/api/tasks/:id/child-review', (req, res) => {
    res.json({ id: record(Number(req.params.id), req.body) })
  })
  app.post('/api/tasks/:id/separate-acceptance', (req, res) => {
    const id = Number(req.params.id)
    const { workRevision, required } = req.body
    const child = parent.get(id)
    if (!child?.parentTaskId || child.workRevision !== workRevision || child.closedAt || child.canceledAt || typeof required !== 'boolean') {
      throw Error('请核对子任务及工作修订')
    }
    db.prepare(required ? 'INSERT OR IGNORE INTO separate_acceptance VALUES (?,?)' :
      'DELETE FROM separate_acceptance WHERE taskId=? AND workRevision=?').run(id, workRevision)
    res.json({ required })
  })
  function summary(id: number, workRevision: number, child: boolean) {
    if (child) return { separateAcceptance: !!separate.get(id, workRevision) }
    return children.get(id) || history.get(id) ? { overall: read(id) } : {}
  }
  function basis(runId: string) {
    const row = saved.get(runId)
    return row ? JSON.parse(String(row.basis)) as OverallDelivery : undefined
  }
  function session(id: number, runId: string, transferId: number | null, projectId: number | null, source: string | null,
    startRevision: (child: number, source: string, question: string, signal: AbortSignal, journal: ActionJournal, agentId?: number) => Promise<string>,
    integration: ReturnType<typeof mountCandidates>, locked?: Candidate) {
    if (!transferId && !children.get(id)) return
    const original = source ? basis(source) : undefined
    const initial = read(id)
    let candidate = locked
    let attempted = false
    const pinned = new Set(candidate?.reviewIds ?? original?.reviewIds ?? initial.reviewIds)
    const adopted = initial.reviews.filter(r => pinned.has(r.id))
    const pending = new Set<number>()
    let checks: OverallCheck[] = []
    function ensureOwner() {
      const change = db.prepare(`SELECT id FROM team_changes WHERE taskId=? AND kind='transfer' ORDER BY id DESC LIMIT 1`).get(id)
      if (change?.id !== transferId || parent.get(id)?.projectId !== projectId || !db.prepare(`SELECT 1 FROM runs r JOIN tasks t ON t.id=r.taskId
        WHERE r.id=? AND r.workRevision=t.workRevision AND r.revokedAt IS NULL AND t.closedAt IS NULL AND t.canceledAt IS NULL`).get(runId)) throw Error('负责人或项目已变化，请重新安排')
    }
    function reports() {
      ensureOwner()
      const selection = read(id)
      const list = db.prepare(`SELECT d.id,d.executor,d.workRevision,d.output,d.evidence,d.revision,d.rejectedAt,
        (SELECT json_extract(data,'$.files') FROM revisions WHERE runId=d.id) AS files FROM deliveries d
        JOIN runs r ON r.id=d.id WHERE d.taskId=? AND d.agentId IS NOT NULL AND d.cwd IS (SELECT path FROM run_sources WHERE id=? AND runId=d.id)
        ORDER BY r.rowid DESC`)
      return { ...selection, candidates: projectId ? integration.list(id) : undefined,
        original: original && { ...original, reviews: selection.reviews.filter(r => original.reviewIds.includes(r.id)) },
        children: children.all(id).map(({ id, workRevision, acceptedRunId }) => {
          const { goal, criteria } = current(Number(id))
          return { id, goal, criteria, workRevision, acceptedRunId, separateAcceptance: !!separate.get(id, workRevision),
            deliveries: list.all(id, projectId).map(d => ({ ...d, files: d.files && JSON.parse(String(d.files)) })) }
        }) }
    }
    function review(input: ReviewInput) {
      ensureOwner()
      const reviewId = record(id, input, runId)
      const history = read(id).reviews
      const updated = history.find(r => r.id === reviewId)!
      for (const prior of history) {
        if (prior.childTaskId === updated.childTaskId && prior.requirementId === updated.requirementId) pinned.delete(prior.id)
      }
      pinned.add(reviewId)
      checks = []
      return reviewId
    }
    async function revise(childRunId: string, issue: string, signal: AbortSignal, journal: ActionJournal, agentId?: number) {
      ensureOwner()
      const child = db.prepare(`SELECT c.id FROM deliveries d JOIN tasks c ON c.id=d.taskId
        WHERE d.id=? AND d.agentId IS NOT NULL AND c.parentTaskId=? AND c.projectId IS ?
        AND d.cwd IS (SELECT path FROM run_sources WHERE id=? AND runId=d.id)`).get(childRunId, id, projectId, projectId)
      if (!child) throw Error('请选择同一项目内的子任务交付')
      // Only forward the relevant issue. The child receives its own exact report and code via schedule().
      for (const r of history.all(id).map(decodeReview)) {
        if (pinned.has(r.id) && r.runId === childRunId) pending.add(r.id)
      }
      const question = `父任务 #${id}${source ? ` 原交付 ${source}` : ''}：${issue}`
      const next = await startRevision(Number(child.id), childRunId, question, signal, journal, agentId)
      signal.throwIfAborted()
      ensureOwner()
      const delivery = db.prepare(`SELECT d.id,d.output,d.evidence,d.revision FROM deliveries d JOIN tasks c ON c.id=d.taskId
        WHERE d.id=? AND c.parentTaskId=? AND c.projectId IS ?`).get(next, id, projectId)
      if (!delivery) throw Error('未取得修订交付，请核对子任务进展和缺口')
      return delivery
    }
    let deliveredTree: string | undefined
    function deliveryBasis(tree: string) {
      deliveredTree = tree
      const reviews = read(id).reviews.filter(r => pinned.has(r.id) && isAdopted(r))
      return { checks, reviews }
    }
    function snapshot(final = false): OverallDelivery {
      const { items, requirements, reviews } = read(id)
      const reviewIds = [...pinned]
      const selected = reviews.filter(r => pinned.has(r.id))
      const document = (path: string) => /^(GLOSSARY\.md|docs\/.*\.md)$/i.test(path)
      const gaps = items.flatMap(({ id: key, text: requirement }) => {
        const own = checks.filter(c => c.requirementId === key)
        const sources = selected.filter(r => r.requirementId === key && r.decision !== 'replace')
        const missing = [...own.flatMap(c => c.gap ? [c.gap] : []), ...sources.flatMap(r =>
          pending.has(r.id) ? [`子任务 #${r.childTaskId} 要求补充，待复核`] :
            r.decision === 'supplement' ? [r.evidence] : r.needsReview ? [r.needsReview] : [])]
        const documents = own.flatMap(c => c.documents ?? [])
        const paths = sources.flatMap(r => r.paths)
        for (const path of new Set(paths)) {
          if (document(path) && !documents.some(d => d.path === path)) {
            missing.push(`待核对项目文档 ${path}。下一步：负责人补充原文并重核交回版本。`)
          }
        }
        if (final && !deliveredTree) for (const doc of documents) {
          if (!doc.verifiedTree) missing.push(`交付版本未核实 ${doc.path} 的指定内容`)
        }
        if (!sources.length && !own.length) missing.push('待提供依据')
        return missing.map(reason => `${requirement}：${reason}`)
      })
      if (selected.some(r => !items.some(i => i.id === r.requirementId))) gaps.push('原采用对应的要求已变化，需重新复核')
      if (selected.length !== reviewIds.length) gaps.push('来源已移出当前项目，需复核')
      const code = selected.filter(r => isAdopted(r) && r.paths.some(path => !document(path)))
      if (!candidate && (attempted || code.length)) gaps.push('尚未交回联调通过的整体候选')
      if (candidate) {
        if (final && (!deliveredTree || deliveredTree !== candidate.tree)) gaps.push('实际交回版本与联调候选不符')
        if (code.some(r => !candidate!.inputs.some(input => input.reviewIds.includes(r.id)))) gaps.push('候选未包含选定的代码交付')
        if (candidate.verification?.code !== 0 || candidate.problem) gaps.push('候选联调尚未通过，请修正并复验')
        if ((candidate.workRevision ?? candidate.cycle) !== parent.get(id)?.workRevision || !sameRequirements(items, candidate.items)) {
          gaps.push('要求或工作修订已变化，请重新联调')
        }
        if (candidate.reviewIds.some(key => !pinned.has(key)) || pinned.size !== candidate.reviewIds.length) {
          gaps.push('复核选择已变化，需重新集成')
        }
      }
      return { items, requirements, reviewIds, checks, gaps, candidateId: candidate?.id }
    }
    async function integrate(command: string, signal: AbortSignal, journal: ActionJournal) {
      ensureOwner()
      attempted = true
      // A corrected adoption or changed requirement needs its own verification, even with the same command.
      const { items, reviewIds } = read(id)
      const finish = journal.begin('integrate_candidate', fingerprint(['integrate_candidate', command, items, reviewIds]))
      const result = await integration.integrate(id, command, signal).catch(error => {
        finish('failed')
        throw error
      })
      finish()
      signal.throwIfAborted()
      ensureOwner()
      return result
    }
    function conclude(items: OverallCheck[], candidateId?: string) {
      ensureOwner()
      if (candidateId !== undefined && locked && locked.id !== candidateId) throw Error('本次交回已指定候选，不可换版')
      const current = requirements(id)
      if (items.some(c => !c.evidence?.trim() && !c.gap?.trim())) {
        throw Error('请按现行要求逐项说明验证依据或缺口')
      }
      const verified = items.map(c => ({ ...c, requirementId: resolveRequirement(current, c),
        documents: c.documents?.map(({ path, excerpt }) => ({ path, excerpt })) }))
      if (candidateId !== undefined && !locked) {
        candidate = candidateRevision(db, id, candidateId, projectId!).candidate
        pinned.clear()
        for (const key of candidate.reviewIds) pinned.add(key)
      }
      checks = verified
      return snapshot()
    }
    const preview = () => children.get(id) || pinned.size ? snapshot(true) : undefined
    function finish(documentGaps: string[] = []) {
      const delivery = preview()
      if (!delivery) return
      delivery.gaps.push(...documentGaps)
      db.prepare('INSERT INTO overall_deliveries VALUES (?,?)').run(runId, JSON.stringify(delivery))
    }
    return { adopted, get candidate() { return candidate }, integrate: projectId && !locked ? integrate : undefined,
      reports, review, revise, conclude, deliveryBasis, preview, finish }
  }
  return { summary, session, basis, read }
}
