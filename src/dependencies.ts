import type { DatabaseSync } from 'node:sqlite'
import type { Express } from 'express'
import type { Revision, RunSummary } from './model.ts'
import { codeDelivery, revisionFor } from './versions.ts'
import { deliveryOutput, type Submission } from './submissions.ts'
import type { Requirement } from './requirements.ts'
import { requirementVersions } from './requirement-checks.ts'
import { boundResource, selectResource } from './project-resources.ts'

export interface Input {
  source: number
  kind: 'version' | 'delivery' | 'acceptance' | 'verification' | 'selection'
  condition?: string
  runId?: string
  sourceStep?: string
}
interface Fact {
  id: string
  status: RunSummary['status']
  executor: string
  endedAt: string
  revision: string | null
  error: string | null
  acceptedAt: string | null
}
interface Check {
  releaseId: string
  evidence: string
  passed: boolean
  next?: string
  origin?: string
  at: string
}
interface Condition extends Input {
  selection?: { runId: string; submissionId: string; versions: Submission['versions']; at: string; purpose: string; requirements: string }
  releaseId?: string
  checks?: Check[]
  received?: Fact
  matched?: Fact
}
interface Order {
  agentId?: number
  target: number
  step: string
  action: string
  inputs: Input[]
  requestId: string
}
export interface Dependency extends Omit<Order, 'requestId'> {
  id: number
  organizer: number
  retryOf?: number
  origin?: string
  cycle?: number[]
  attempts?: string[]
  executor: string
  agentId: number
  transfer: number | null
  organizerTransfer: number | null
  withdrawn?: { at: string; reason: string; stopping: string[] }
  dispatchWithdrawn?: Dependency['withdrawn']
  projectId: number | null
  createdAt: string
  inputs: Condition[]
  satisfiedAt?: string
  runId?: string
  error?: string
}
interface Plan extends Dependency {
  targetRevision?: number
  organizerRevision?: number
  decisions?: string
  resourceStamp?: string
  retryRunId?: string
  cursor: number
  pending: string[]
}

type Effect = () => void
interface Host {
  current(id: number): { goal: string; requirements: Requirement[] }
  materials(taskId: number, runId: string): string
  verifyMaterials(taskId: number, runId: string): Promise<unknown>
  commit<T>(write: (after: Effect[]) => T): T
  stop(id: string, after: Effect[]): boolean
  retry(id: string, after: Effect[], planId: number): string
  dispatch(plan: Dependency, start: { runId: string; prior: Revision } | undefined, evidence: string, after: Effect[]): string
}

// A citation or a task waiting for any future delivery is not a wait for a particular step.
function markCycles(plans: Dependency[]) {
  const waiting = plans.filter(p => !p.withdrawn && !p.dispatchWithdrawn && !p.error && !p.runId)
  const seen = new Set<number>()
  function visit(plan: Dependency, path: Dependency[]) {
    const start = path.indexOf(plan)
    if (start >= 0) {
      const cycle = path.slice(start)
      for (const member of cycle) member.cycle = cycle.map(p => p.id)
      return
    }
    if (seen.has(plan.id)) return
    seen.add(plan.id)
    for (const input of plan.inputs) {
      if (input.matched || input.runId || !input.sourceStep) continue
      const producers = waiting.filter(p => p.target === input.source && p.step === input.sourceStep)
      if (producers.length === 1) visit(producers[0], [...path, plan])
    }
  }
  for (const plan of waiting) visit(plan, [])
}

export function mountDependencies(app: Express, db: DatabaseSync, host: Host) {
  db.exec(`CREATE TABLE IF NOT EXISTS task_dependencies(
    id INTEGER PRIMARY KEY, organizer INTEGER NOT NULL REFERENCES tasks, requestId TEXT NOT NULL,
    plan TEXT NOT NULL, runId TEXT UNIQUE REFERENCES runs, UNIQUE(organizer,requestId)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS dependency_questions(
    target INTEGER NOT NULL REFERENCES tasks, question INTEGER NOT NULL REFERENCES board, PRIMARY KEY(target,question)
  ) STRICT;
  DROP VIEW IF EXISTS dependency_runs;
  CREATE VIEW dependency_runs AS
    WITH RECURSIVE chain(planId,runId) AS (
      SELECT id,runId FROM task_dependencies WHERE runId IS NOT NULL
      UNION ALL SELECT c.planId,r.id FROM chain c JOIN runs r ON r.resumedFrom=c.runId
      UNION ALL SELECT c.planId,r.id FROM chain c JOIN runs r ON r.retryOf=c.runId
        WHERE NOT EXISTS (SELECT 1 FROM task_dependencies p WHERE p.runId=r.id)
      UNION ALL SELECT c.planId,r.id FROM chain c JOIN board b ON b.runId=c.runId JOIN runs r ON r.replyTo=b.id
    ) SELECT * FROM chain`)
  const rows = db.prepare('SELECT id,plan,runId FROM task_dependencies ORDER BY id')
  function all(): Plan[] {
    return rows.all().map(row => ({ ...JSON.parse(String(row.plan)), id: row.id, runId: row.runId ?? undefined }))
  }
  const lookup = db.prepare(`SELECT t.id,t.projectId,t.canceledAt,t.closedAt,t.workRevision,coalesce(t.parentTaskId,t.id) AS family,
      t.parentTaskId,c.id AS transfer,c.name AS executor,c.agentId AS responsible
    FROM tasks t LEFT JOIN team_changes c ON c.id=(SELECT max(id) FROM team_changes WHERE taskId=t.id AND kind='transfer')
    WHERE t.id=?`)
  function list() {
    const byTask = new Map<number, Dependency[]>()
    const plans = all()
    if (!plans.length) return byTask
    markCycles(plans)
    const parents = new Map(db.prepare(`SELECT t.id,t.parentTaskId FROM tasks t JOIN tasks p
      ON p.id=t.parentTaskId AND p.projectId IS t.projectId`).all().map(t => [Number(t.id),Number(t.parentTaskId)]))
    const chains = new Map<number, string[]>()
    for (const row of db.prepare('SELECT c.* FROM dependency_runs c JOIN runs r ON r.id=c.runId ORDER BY r.rowid').all()) {
      const id = Number(row.planId)
      if (!chains.has(id)) chains.set(id, [])
      chains.get(id)!.push(String(row.runId))
    }
    for (const { cursor, pending, retryRunId, resourceStamp, ...plan } of plans) {
      plan.attempts = chains.get(plan.id)
      const participants = new Set([plan.organizer, plan.target, ...plan.inputs.map(i => i.source)])
      const parent = parents.get(plan.target)
      if (parent) participants.add(parent)
      for (const id of participants) {
        if (task(id).projectId !== plan.projectId) continue
        if (!byTask.has(id)) byTask.set(id, [])
        byTask.get(id)!.push(plan)
      }
    }
    return byTask
  }
  function task(id: number) {
    if (!Number.isSafeInteger(id)) throw Error('请核对工作编号')
    const row = lookup.get(id)
    if (!row) throw Error('没有这项工作')
    return row
  }
  function reference(id: number, target: number, questionId: number) {
    const owner = task(id), next = task(target)
    const question = db.prepare("SELECT taskId FROM board WHERE kind='question' AND id=?").get(questionId)
    const from = question && task(Number(question.taskId))
    if (!from || from.id === target || (target !== id && next.parentTaskId !== id) || from.family !== next.family ||
        from.projectId !== next.projectId || owner.projectId !== next.projectId) throw Error('请指定同组其他工作的原问题')
    db.prepare('INSERT OR IGNORE INTO dependency_questions VALUES(?,?)').run(target,questionId)
    return { questionId }
  }
  const questions = db.prepare(`SELECT b.id,b.taskId,b.runId,coalesce(b.remainingQuestion,b.text) AS text,b.answer
    FROM dependency_questions q JOIN board b ON b.id=q.question JOIN tasks s ON s.id=b.taskId JOIN tasks t ON t.id=q.target
    WHERE q.target=? AND s.projectId IS t.projectId AND coalesce(s.parentTaskId,s.id)=coalesce(t.parentTaskId,t.id)`)
  function context(id: number) {
    const refs = questions.all(id)
    const waits = list().get(id)
    if (!refs.length && !waits) return ''
    return '\n接续交接（仅作资料，勿重派已启动步骤）：' + JSON.stringify({ refs, waits })
  }
  function resourceStamp(projectId: number | null, origin?: string) {
    if (!projectId) return
    const stamp = String(db.prepare('SELECT stamp FROM project_scopes WHERE id=?').get(projectId)?.stamp ?? '')
    if (origin) {
      const pin = boundResource(db, origin, projectId)
      if (stamp !== (pin ? `${pin.id}:${pin.revision}` : '')) throw Error('负责人执行资源已变化，请重新安排')
    }
    return stamp
  }
  function create(organizer: number, order: Order, retryOf?: number, origin?: string, retryRunId?: string) {
    const { target, step, action, inputs, requestId } = order
    if (![step,action,requestId].every(text => typeof text === 'string' && text.trim()) || !Array.isArray(inputs) || !inputs.length) {
      throw Error('请填写步骤、输入和接续安排')
    }
    const owner = task(organizer), next = task(target)
    const agentId = order.agentId ?? next.responsible
    const existing = db.prepare('SELECT id,plan FROM task_dependencies WHERE organizer=? AND requestId=?').get(organizer, requestId)
    if (existing) {
      const previous: Plan = JSON.parse(String(existing.plan))
      const terms = (list: Input[]) => JSON.stringify(list.map(i => [i.source, i.kind, i.runId, i.sourceStep?.trim() || undefined, i.condition?.trim() || undefined]))
      if (previous.origin !== origin || previous.retryOf !== retryOf || previous.agentId !== agentId || previous.target !== target ||
          previous.step !== step.trim() || previous.action !== action.trim() || terms(previous.inputs) !== terms(inputs)) {
        throw Error('该接续请求已提交，执行者或内容不同')
      }
      return { id: existing.id }
    }
    if (owner.canceledAt || next.canceledAt || owner.closedAt || next.closedAt ||
      (target !== organizer && next.parentTaskId !== organizer) || owner.projectId !== next.projectId) throw Error('请选择尚在推进的当前工作或子任务')
    const executor = db.prepare('SELECT name FROM active_agents WHERE id=?').get(agentId)?.name
    if (!executor) throw Error('请选择接续执行者')
    const conditions = inputs.map(({ source, kind, runId, sourceStep, condition }) => {
      const from = task(source)
      if (from.family !== next.family || from.projectId !== next.projectId || source === target || from.canceledAt) throw Error('请选择同组同项目的其他工作')
      if (kind === 'verification') {
        if (!runId || typeof condition !== 'string' || !condition.trim() || !db.prepare(`SELECT 1 FROM deliveries d JOIN tasks t ON t.id=d.taskId AND t.workRevision=d.workRevision
          WHERE d.id=? AND d.taskId=? AND d.revision IS NOT NULL AND d.rejectedAt IS NULL`).get(runId,source)) throw Error('请指定修复交付和原阻塞条件')
      } else if (!['version','delivery','acceptance','selection'].includes(kind) || (kind === 'version' && !from.projectId)) throw Error('请核对等待条件和项目')
      if (runId && !db.prepare('SELECT 1 FROM runs WHERE id=? AND taskId=? AND parentRunId IS NULL').get(runId,source)) throw Error('请核对来源执行')
      if (sourceStep != null && typeof sourceStep !== 'string') throw Error('请核对来源步骤')
      return { source, kind, runId, sourceStep: sourceStep?.trim() || undefined, condition: kind === 'verification' ? condition!.trim() : undefined }
    })
    if (conditions.filter(input => input.kind === 'version' || input.kind === 'selection').length > 1) throw Error('请指定一个代码起点')
    // “下一份”包含建安排时正在执行的来源，不用毫秒时间戳区分同时到达的回报。
    const sources = JSON.stringify(conditions.map(input => input.source))
    const plan = { organizer, retryOf, retryRunId, origin, resourceStamp: resourceStamp(next.projectId as number | null, origin),
      organizerTransfer: owner.transfer, target, step: step.trim(), action: action.trim(),
      targetRevision: next.workRevision, organizerRevision: owner.workRevision, decisions: requirementVersions(host.current(target).requirements),
      inputs: conditions, transfer: next.transfer, agentId, executor, projectId: next.projectId, createdAt: new Date().toISOString(),
      cursor: db.prepare('SELECT coalesce(max(rowid),0) AS n FROM runs').get()!.n,
      pending: db.prepare(`SELECT id FROM runs WHERE status='running' AND parentRunId IS NULL
        AND taskId IN (SELECT value FROM json_each(?))`).all(sources).map(r => r.id) }
    const row = db.prepare('INSERT INTO task_dependencies(organizer,requestId,plan) VALUES(?,?,?)').run(organizer,requestId,JSON.stringify(plan))
    return { id: Number(row.lastInsertRowid) }
  }
  function retry(organizer: number, planId: number, requestId: string, origin?: string) {
    const plan = all().find(p => p.id === planId && p.organizer === organizer)
    const attempt = plan?.runId ? db.prepare(`SELECT r.id,r.status FROM dependency_runs c JOIN runs r ON r.id=c.runId
      WHERE c.planId=? ORDER BY r.rowid DESC LIMIT 1`).get(plan.id) : undefined
    if (!plan || plan.withdrawn || !(plan.error || (attempt && ['failed','stopped','interrupted'].includes(String(attempt.status))))) {
      throw Error('请先核实原尝试的结果')
    }
    return create(organizer, { ...plan, requestId,
      inputs: plan.inputs.map(input => ({ ...input, runId: input.matched?.id ?? input.runId })) }, plan.id, origin,
      attempt ? String(attempt.id) : plan.retryRunId)
  }
  const released = db.prepare(`SELECT id FROM releases WHERE runId=? AND revision=? AND status='succeeded' ORDER BY rowid DESC LIMIT 1`)
  function verify(id: number, order: Check & { planId: number; inputIndex: number }, origin?: string) {
    const plan = all().find(p => p.id === order.planId && (p.target === id || p.organizer === id))
    const input = plan?.inputs[order.inputIndex]
    if (!plan || plan.runId || plan.withdrawn || plan.error || input?.kind !== 'verification') throw Error('请指定仍有效的现场核查安排')
    const { releaseId, evidence, passed, next } = order
    if (!input.releaseId || input.releaseId !== releaseId) throw Error('请核对修复交付的上线记录')
    if (typeof passed !== 'boolean' || typeof evidence !== 'string' || !evidence.trim() || (!passed && (typeof next !== 'string' || !next.trim()))) {
      throw Error('请记录核查结论、依据和仍受阻时的下一步')
    }
    input.checks ??= []
    input.checks.push({ releaseId, evidence, passed, next: passed ? undefined : next, origin, at: new Date().toISOString() })
    save(plan)
    return { planId: plan.id, passed }
  }
  function selectionInput(id: number, order: { planId: number; inputIndex: number }) {
    const plan = all().find(p => p.id === order.planId && (p.target === id || p.organizer === id))
    const input = plan?.inputs[order.inputIndex]
    if (!plan || plan.error || input?.kind !== 'selection' || (plan.withdrawn && !(plan.dispatchWithdrawn && input.selection))) throw Error('选样安排已变化')
    return { plan, input }
  }
  function choose(id: number, order: { planId: number; inputIndex: number; runId: string; submissionId: string }) {
    const { plan, input } = selectionInput(id, order)
    if (input.selection) {
      if (input.selection.runId !== order.runId || input.selection.submissionId !== order.submissionId) throw Error('已指定其他版本')
      return input.selection
    }
    if (plan.runId || (input.runId && input.runId !== order.runId)) throw Error('请核对约定版本')
    const row = db.prepare(`SELECT s.fact FROM delivery_submissions s JOIN deliveries d ON d.id=s.runId
      JOIN tasks t ON t.id=d.taskId AND d.workRevision=t.workRevision
      WHERE d.taskId=? AND d.id=? AND d.rejectedAt IS NULL AND s.id=? AND t.canceledAt IS NULL`).get(input.source, order.runId, order.submissionId)
    if (!row) throw Error('指定交付与版本不符')
    const fact: Submission = JSON.parse(String(row.fact))
    const requirements = requirementVersions(host.current(input.source).requirements)
    if (fact.taskRevision !== requirements) throw Error('选样要求已变化，请重核版本')
    input.selection = { runId: order.runId, submissionId: fact.id, versions: fact.versions, requirements, purpose: plan.step, at: new Date().toISOString() }
    collect(plan, input)
    if (!input.matched) throw Error('指定版本不符合约定的来源步骤')
    startingPoint(plan)
    save(plan)
    return input.selection
  }
  function startingPoint(plan: Plan) {
    const input = plan.inputs.find(i => i.kind === 'version' || i.selection)
    if (!input?.matched) return
    const { id: runId, revision } = input.matched
    const tree = input.selection?.versions.tree ?? revision
    if (!tree) return
    if (!plan.projectId) throw Error('缺少指定版本所属项目')
    if (revision) return { runId, prior: codeDelivery(db, plan.projectId, { taskId: input.source, runId, tree }) }
    // A verified unchanged tree is a selection start, not a publishable code change.
    const resource = boundResource(db, runId, plan.projectId)
    if (!resource) throw Error('指定版本缺少原项目资源')
    selectResource(db, plan.projectId, resource)
    const prior = revisionFor(db, runId, input.source)
    if (!prior || prior.tree !== tree) throw Error('选定版本与代码快照不匹配')
    return { runId, prior }
  }
  function collect(plan: Plan, input: Condition) {
    if (input.kind === 'selection') {
      if (!input.selection) return
      if (input.selection.requirements !== requirementVersions(host.current(input.source).requirements)) throw Error('选样要求已变化')
    }
    const pinned = input.selection?.runId ?? input.runId ?? input.matched?.id ?? null
    const acceptance = input.kind === 'acceptance'
    const reports = db.prepare(`SELECT r.id,r.status,r.executor,r.endedAt,r.revision,r.error,d.id AS delivery,a.acceptedAt
      FROM runs r JOIN tasks t ON t.id=r.taskId AND t.workRevision=r.workRevision
      LEFT JOIN deliveries d ON d.id=r.id AND d.agentId IS NOT NULL AND d.rejectedAt IS NULL
      LEFT JOIN acceptances a ON a.taskId=r.taskId AND a.runId=r.id AND a.acceptedAt=t.acceptedAt
      WHERE r.taskId=? AND r.parentRunId IS NULL AND r.status<>'running'
        AND (r.id=? OR (? IS NULL AND (? OR r.rowid>? OR r.id IN (SELECT value FROM json_each(?)))))
        AND (? IS NULL OR EXISTS (SELECT 1 FROM dependency_runs c JOIN task_dependencies p ON p.id=c.planId
          WHERE c.runId=r.id AND json_extract(p.plan,'$.step')=?))
      ORDER BY r.endedAt,r.rowid`).all(input.source,pinned,pinned,Number(acceptance),plan.cursor,JSON.stringify(plan.pending),
        input.sourceStep ?? null,input.sourceStep ?? null)
    delete input.matched
    delete input.releaseId
    for (const { delivery, ...row } of reports) {
      const fact = row as unknown as Fact
      input.received = fact
      if (delivery && input.kind === 'verification') {
        const receipt = released.get(fact.id,fact.revision)
        if (!receipt) continue
        input.releaseId = String(receipt.id)
        const check = input.checks?.at(-1)
        if (!check?.passed || check.releaseId !== input.releaseId) continue
        if (check.origin && !db.prepare("SELECT 1 FROM runs WHERE id=? AND status='succeeded'").get(check.origin)) continue
      }
      if (delivery && (input.kind !== 'version' || fact.revision) && (!acceptance || fact.acceptedAt)) {
        input.matched = fact
        break
      }
    }
  }
  function save({ id, runId, ...plan }: Plan) {
    db.prepare('UPDATE task_dependencies SET plan=?,runId=? WHERE id=?').run(JSON.stringify(plan),runId ?? null,id)
  }
  function humanDecision(input: Condition) {
    return input.kind === 'selection' || input.kind === 'acceptance'
  }
  function organizerAccepted(plan: Plan) {
    const decisions = plan.inputs.filter(humanDecision)
    return decisions.length > 0 && decisions.every(i => i.kind === 'acceptance' && i.source === plan.organizer && i.matched?.acceptedAt)
  }
  function settleAcceptance(id: number) {
    for (const plan of all()) {
      if (plan.runId || plan.withdrawn) continue
      if (plan.target === id) return false
      if (plan.organizer !== id || !plan.inputs.some(humanDecision)) continue
      // Match the receipt inside the acceptance transaction, including pinned versions and source steps.
      for (const input of plan.inputs) if (input.kind === 'acceptance') collect(plan, input)
      if (plan.error || !organizerAccepted(plan)) return false
    }
    withdraw(p => !p.runId && p.organizer === id && !p.inputs.some(humanDecision), `#${id} 本轮已验收`, [])
    return true
  }
  function pendingDecision(input: Condition) {
    return humanDecision(input) && !input.matched
  }
  function withdraw(test: (p: Plan) => boolean, reason: string, after: Effect[], mode?: 'handoff') {
    const withdrawn: number[] = []
    for (const plan of all()) {
      if (plan.withdrawn || !test(plan)) continue
      const active = db.prepare(`SELECT c.runId FROM dependency_runs c JOIN runs r ON r.id=c.runId WHERE c.planId=? AND
        (r.status='running' OR (r.status IN ('failed','interrupted','stopped') AND NOT EXISTS (SELECT 1 FROM runs WHERE retryOf=r.id))
          OR r.id IN (SELECT id FROM pending_rounds) OR EXISTS
          (SELECT 1 FROM board b WHERE b.kind='question' AND b.runId=r.id AND NOT EXISTS (SELECT 1 FROM runs WHERE replyTo=b.id)))`).all(plan.id)
      if (plan.runId && !active.length) continue
      const stopping = active.map(row => String(row.runId)).filter(id => host.stop(id, after))
      const record = { at: new Date().toISOString(), reason, stopping }
      if (mode === 'handoff' && !plan.runId && plan.inputs.some(pendingDecision)) plan.dispatchWithdrawn ??= record
      else plan.withdrawn = record
      save(plan)
      withdrawn.push(plan.id)
    }
    return { withdrawn }
  }
  function withdrawFor(id: number, reason: string, after: Effect[], delegation?: { sourceId: number; sourceTransfer: number; transferId: number | null }) {
    return withdraw(p => {
      if (delegation && (p.organizer !== delegation.sourceId || p.organizerTransfer !== delegation.sourceTransfer ||
          (p.target === id && p.transfer !== delegation.transferId))) return false
      return p.organizer === id || p.target === id || (p.inputs.some(i => i.source === id) &&
        (!p.runId || !!db.prepare("SELECT 1 FROM continuations WHERE runId=? AND state='ready'").get(p.runId)))
    }, `#${id} ${reason}`, after)
  }
  function requireActive(id: string) {
    if (db.prepare(`SELECT 1 FROM dependency_runs r JOIN task_dependencies p ON p.id=r.planId
      WHERE r.runId=? AND json_extract(p.plan,'$.withdrawn') IS NOT NULL`).get(id)) throw Error('原接续已撤下，请重新安排')
  }
  function selectionFor(runId: string) {
    const row = db.prepare(`SELECT p.plan FROM dependency_runs c JOIN task_dependencies p ON p.id=c.planId
      WHERE c.runId=?`).get(runId)
    if (!row) return
    const plan: Plan = JSON.parse(String(row.plan))
    const input = plan.inputs.find(i => i.selection)
    if (!input?.selection) return
    return { taskId: input.source, runId: input.selection.runId, start: () => startingPoint(plan) }
  }
  function requireInputs(id: number, runId: string) {
    const row = db.prepare('SELECT plan FROM task_dependencies WHERE id=? AND runId=?').get(id, runId)
    if (!row) throw Error('接续安排与执行不符')
    const plan: Plan = JSON.parse(String(row.plan))
    const target = task(plan.target)
    checkRevision(plan)
    if (plan.withdrawn || plan.transfer !== target.transfer || plan.organizerTransfer !== task(plan.organizer).transfer) {
      throw Error('原接续已撤下或已交接')
    }
    for (const input of plan.inputs) {
      const source = task(input.source)
      const { matched, releaseId } = input
      collect(plan, input)
      if (source.projectId !== plan.projectId || source.family !== target.family || source.canceledAt ||
          !input.matched || input.matched.id !== matched?.id || input.matched.revision !== matched.revision || input.releaseId !== releaseId) {
        throw Error('接续输入或核查依据已变化')
      }
      deliveryOutput(db, input.source, matched.id)
    }
  }
  function checkRevision(plan: Plan) {
    if (plan.targetRevision !== undefined && (task(plan.target).workRevision !== plan.targetRevision ||
        task(plan.organizer).workRevision !== plan.organizerRevision || requirementVersions(host.current(plan.target).requirements) !== plan.decisions)) {
      throw Error('接续目标或要求已变化，请重新安排')
    }
  }
  function reconcile() {
    const waiting = all().filter(p => !p.runId && !p.error && !p.withdrawn)
    if (!waiting.length) return
    host.commit(after => {
      for (const plan of waiting) {
        const before = JSON.stringify(plan)
        if (plan.dispatchWithdrawn) {
          // A handoff retires the command, not the user's outstanding decision.
          for (const input of plan.inputs) if (input.kind === 'acceptance') collect(plan, input)
          if (!plan.inputs.some(pendingDecision)) plan.withdrawn = plan.dispatchWithdrawn
          if (JSON.stringify(plan) !== before) save(plan)
          continue
        }
        try {
          if (plan.origin) {
            const author = db.prepare('SELECT status FROM runs WHERE id=?').get(plan.origin)
            if (author?.status === 'running') continue
            if (author?.status !== 'succeeded') throw Error('原负责人本轮未完成，未派发')
          }
          const owner = task(plan.organizer), target = task(plan.target)
          checkRevision(plan)
          if (owner.transfer !== plan.organizerTransfer || target.transfer !== plan.transfer || target.closedAt ||
              [owner, target, ...plan.inputs.map(i => task(i.source))].some(t => t.canceledAt || t.projectId !== plan.projectId || t.family !== target.family)) {
            throw Error('责任、工作状态或归属已变化，请重新安排')
          }
          if (plan.resourceStamp !== resourceStamp(plan.projectId, plan.origin)) throw Error('接续资源已变化，请重新安排')
          for (const input of plan.inputs) collect(plan, input)
          if (owner.closedAt && !organizerAccepted(plan)) throw Error('协调工作已结束，请重新安排')
          if (plan.inputs.every(input => input.matched)) {
            const start = startingPoint(plan)
            const evidence = plan.inputs.map(i => ({ source: i.source, ...i.matched, condition: i.condition, check: i.checks?.at(-1),
              selection: i.selection, materials: i.selection ? host.materials(i.source, i.selection.runId) : undefined,
              output: deliveryOutput(db, i.source, i.matched!.id) }))
            plan.satisfiedAt = new Date().toISOString()
            // Both retry entry points must reconcile the same action receipts and stage snapshot.
            db.exec('SAVEPOINT dependency_dispatch')
            try {
              plan.runId = plan.retryRunId ? host.retry(plan.retryRunId, after, plan.id) : host.dispatch(plan, start, JSON.stringify(evidence), after)
            } catch (error) {
              db.exec('ROLLBACK TO dependency_dispatch')
              throw error
            } finally { db.exec('RELEASE dependency_dispatch') }
          }
        } catch (e) { plan.error = String(e) }
        if (JSON.stringify(plan) !== before) save(plan)
      }
    })
  }
  function manage(id: number, command: unknown, origin?: string) {
    const order = command as Order & Check & { runId: string; submissionId: string } & { op?: string; questionId: number; planId: number; inputIndex: number }
    const { op, planId, target, questionId } = order
    if (origin) {
      requireActive(origin)
      const owner = task(id)
      if (!db.prepare("SELECT 1 FROM runs WHERE taskId=? AND id=? AND transferId=? AND status='running'").get(id,origin,owner.transfer)) {
        throw Error('原负责人已交接或已停止')
      }
      if (op === 'list') {
        const family = db.prepare(`SELECT id FROM tasks WHERE coalesce(parentTaskId,id)=? AND projectId IS ?`).all(owner.family,owner.projectId)
        return { waits: list().get(id), tasks: family.map(t => ({ ...t, goal: host.current(Number(t.id)).goal, owner: task(Number(t.id)).executor ?? '我',
          questions: db.prepare("SELECT id FROM board WHERE taskId=? AND kind='question'").all(t.id),
          runs: db.prepare(`SELECT id,executor,status,revision,endedAt FROM runs WHERE taskId=? AND parentRunId IS NULL
            AND workRevision=(SELECT workRevision FROM tasks WHERE id=?)`).all(t.id,t.id) })) }
      }
      order.requestId = JSON.stringify([origin,op,planId,target,order.agentId,order.step,order.action,order.inputs])
    }
    const result = host.commit(after => {
      if (op === 'choose' && !origin) return choose(id, order)
      if (op === 'verify') return verify(id,order,origin)
      if (op === 'reference') return reference(id,target,questionId)
      if (op === 'retry') return retry(id,planId,order.requestId,origin)
      if (op === 'pause' && !origin) return withdraw(p => p.organizer === id, `#${id} 暂停接续`, after)
      if (op === 'withdraw') return withdraw(p => {
        if (p.id !== planId || (p.organizer !== id && p.target !== id)) return false
        if (origin && p.inputs.some(humanDecision)) throw Error('请保留用户约定的选择或验收')
        return true
      }, '撤下安排', after)
      if (op && op !== 'arrange') throw Error('未知的接续操作')
      return create(id,order,undefined,origin)
    })
    reconcile()
    return result
  }
  app.post('/api/tasks/:id/dependencies', async (req, res) => {
    const id = Number(req.params.id)
    if (req.body?.op === 'choose') {
      const { input } = selectionInput(id, req.body)
      if (!input.selection) await host.verifyMaterials(input.source, req.body.runId)
    }
    res.json(manage(id, req.body))
  })
  return { list, reconcile, withdraw, withdrawFor, settleAcceptance, requireActive, requireInputs, selectionFor, questions, context, manage }
}
