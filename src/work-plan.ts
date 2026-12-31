import type { DatabaseSync } from 'node:sqlite'
import { Type, type Static } from 'typebox'
import type { taskTeam } from './team.ts'
import type { CodeStart } from './model.ts'
import { codeDelivery, forkHistory } from './versions.ts'
import type { requirements, proofSchema, Requirement } from './requirements.ts'
import { requirementChecks } from './requirement-checks.ts'

const text = Type.String({ pattern: '\\S' })
export const briefSchema = Type.Object({
  key: Type.String({ pattern: '\\S', description: '本工作内稳定的分工标识，同一安排重试沿用' }),
  goal: text, ownerAgentId: Type.Integer(), criteria: text,
  requirementKeys: Type.Array(Type.String(), { description: '从 read_plan 明确选择与本分工相关的现行要求编号，必须包含适用的用户限制；没有相关项时传 []。' }),
  materials: Type.Optional(Type.String({ description: '明确选用的可共享材料、摘录或缺口，不转发私信和整块黑板' })),
  startFrom: Type.Optional(Type.Object({ taskId: Type.Integer(), runId: text, tree: text }, { description: '同项目指定交付的完整代码起点，独立复制，不传递原工作上下文' })),
  promotion: Type.Optional(Type.Object({ runId: text, quote: text }, { description: '提升 read_plan 中本工作的调查，摘录实际证据，goal 只写剩余目标' })),
  related: Type.Optional(Type.Boolean({ description: '另建独立关联工作。默认拆为子任务；已在第二层则建同级。' })),
})
export const actionSchema = Type.Object({
  planId: Type.Integer(), action: Type.Union([Type.Literal('file'), Type.Literal('start'), Type.Literal('adjust'),
    Type.Literal('merge'), Type.Literal('detach'), Type.Literal('cancel'), Type.Literal('archive')]),
  ownerAgentId: Type.Optional(Type.Integer()), targetTaskId: Type.Optional(Type.Integer()),
  note: Type.Optional(Type.String({ description: '调整后的剩余工作或撤下安排的原因' })),
  requirementKeys: Type.Optional(Type.Array(Type.String(), { description: '调整时追加传递的要求编号' })),
})
type Brief = Static<typeof briefSchema>
type Action = Static<typeof actionSchema>
type Effect = () => void
interface Host {
  dir: string
  requirements: ReturnType<typeof requirements>
  teams: ReturnType<typeof taskTeam>
  stop(id: string, after: Effect[]): boolean
  withdrawFor(id: number, reason: string, after: Effect[], delegation: Plan): void
  transfer(id: number, input: Parameters<Host['teams']['update']>[1], after: Effect[]): ReturnType<Host['teams']['read']>
  commit<T>(write: (after: Effect[]) => T): T
  create(input: { goal: string; criteria: string; projectId: number | null; context: string }, creator: string, start?: CodeStart & { root: string }): number
  start(id: number, input: { agentId: number; requestId: string; transferId: number; projectId: number | null; consultantIds: number[] }, after: Effect[]): { id: string }
}
interface Plan {
  planId: number; sourceId: number; taskId: number | null; brief: string; runId: string | null; transferId: number | null
  sourceTransfer: number; projectId: number | null; retired: string | null; revision: number
}
export interface PlanSummary {
  planId: number; taskId: number | null; goal: string; owner: string; history: string[]; execution?: string; requirements: Requirement[]
}

export function workPlans(db: DatabaseSync, host: Host) {
  db.exec(`CREATE TABLE IF NOT EXISTS work_plans (
    planId INTEGER PRIMARY KEY, sourceId INTEGER NOT NULL REFERENCES tasks, planKey TEXT NOT NULL, brief TEXT NOT NULL,
    taskId INTEGER UNIQUE REFERENCES tasks, transferId INTEGER REFERENCES team_changes, runId TEXT REFERENCES runs,
    promotedRun TEXT UNIQUE REFERENCES runs, sourceTransfer INTEGER REFERENCES team_changes,
    projectId INTEGER REFERENCES projects, retired TEXT, revision INTEGER NOT NULL DEFAULT 0,
    UNIQUE(sourceId,planKey)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS work_plan_history (
    id INTEGER PRIMARY KEY, planId INTEGER NOT NULL REFERENCES work_plans, byRun TEXT REFERENCES runs,
    event TEXT NOT NULL, createdAt TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS plan_events ON work_plan_history(planId);`)
  const log = (id: number, run: string | null, event: string) => db.prepare(
    'INSERT INTO work_plan_history(planId,byRun,event,createdAt) VALUES (?,?,?,?)').run(id, run, event, new Date().toISOString())
  const { teams, requirements } = host
  function origin(id: number) {
    return db.prepare(`SELECT p.sourceId,p.promotedRun,r.executor FROM work_plans p JOIN tasks s ON s.id=p.sourceId
      JOIN tasks t ON t.id=p.taskId LEFT JOIN runs r ON p.promotedRun=r.id
      WHERE p.taskId=? AND t.projectId IS s.projectId AND s.projectId IS p.projectId`).get(id)
  }
  function investigations(id: number) {
    return db.prepare(`SELECT r.id,r.executor,r.status,r.assignment,r.output,p.taskId promotedTo FROM runs r
      LEFT JOIN work_plans p ON p.promotedRun=r.id WHERE r.taskId=? AND r.parentRunId IS NOT NULL ORDER BY r.rowid DESC`).all(id)
  }
  function retire(row: Plan, run: string | null, action: string, after: Effect[], target?: number, note?: string) {
    const { taskId, planId, sourceId } = row
    const parent = taskId && db.prepare('SELECT parentTaskId FROM tasks WHERE id=?').get(taskId)!.parentTaskId
    const destination = target ? `剩余要求转交 #${target}` : `剩余要求归父任务 #${parent || sourceId} 负责人`
    if (taskId) {
      host.withdrawFor(taskId, action, after, row)
      const remaining = requirements.read(taskId).filter(i => i.text && !i.proof)
      if (target) requirements.share(taskId, target, remaining.map(i => i.key))
      db.prepare('DELETE FROM requirement_links WHERE taskId=?').run(taskId)
      log(planId, run, [action, note, destination, remaining.map(i => `${i.key} ${i.text}`).join('；')].filter(Boolean).join(' · '))
    } else log(planId, run, [action, note, destination].filter(Boolean).join(' · '))
    db.prepare('UPDATE work_plans SET retired=? WHERE planId=?').run(action, planId)
  }
  function withdraw(taskId: number, reason: string, after: Effect[]) {
    const row = db.prepare('SELECT * FROM work_plans WHERE taskId=? AND retired IS NULL').get(taskId) as unknown as Plan | undefined
    if (row) retire(row, null, reason, after)
  }
  // Only the dispatch made by this plan and its own continuations belong to it.
  function stopDispatch(row: Plan, after: Effect[]) {
    if (!row.runId) return
    const runs = db.prepare(`WITH RECURSIVE chain(id) AS (VALUES (?) UNION SELECT r.id FROM runs r JOIN chain c ON r.resumedFrom=c.id)
      SELECT id FROM chain`).all(row.runId)
    for (const r of runs) host.stop(String(r.id), after)
  }
  function summaries(id: number): PlanSummary[] {
    const rows = db.prepare(`SELECT p.*, r.status, r.sessionId FROM work_plans p LEFT JOIN runs r ON p.runId=r.id
      JOIN tasks s ON p.sourceId=s.id LEFT JOIN tasks t ON p.taskId=t.id
      JOIN tasks viewer ON viewer.id=? AND viewer.projectId IS p.projectId
      WHERE (p.sourceId=viewer.id OR t.parentTaskId=viewer.id) AND s.projectId IS p.projectId
        AND (p.taskId IS NULL OR t.projectId IS s.projectId) ORDER BY p.planId`).all(id)
    return rows.map(row => {
      const brief: Brief = JSON.parse(String(row.brief))
      const taskId = row.taskId as number | null
      const history = db.prepare('SELECT event FROM work_plan_history WHERE planId=? ORDER BY id').all(row.planId).map(h => String(h.event))
      const delegation = db.prepare(`SELECT 1 FROM team_changes c WHERE c.id=? AND NOT EXISTS
        (SELECT 1 FROM team_changes x WHERE x.taskId=c.taskId AND x.kind='transfer' AND x.id>c.id)`)
      if (!row.retired && !row.runId && (!delegation.get(row.sourceTransfer) || (taskId && !delegation.get(row.transferId)))) {
        history.push('原交接已结束，未分派')
      }
      const conditions = taskId ? requirements.read(taskId) : []
      return { planId: Number(row.planId), taskId, goal: conditions[0]?.text ?? brief.goal, history,
        requirements: conditions.filter(i => i.sourceId !== taskId),
        owner: taskId ? teams.read(taskId).owner : String(db.prepare('SELECT name FROM agents WHERE id=?').get(brief.ownerAgentId)!.name),
        execution: row.status ? (row.sessionId ? '已执行 · ' : '未进入会话 · ') + ({ running: '进行中', succeeded: '正常结束',
          failed: '失败', stopped: '停止', interrupted: '中断' }[String(row.status)]) : undefined }
    })
  }
  function owner(sourceId: number, run: string, transfer: number, projectId: number | null, members: number[]) {
    function current() {
      const source = db.prepare('SELECT * FROM tasks WHERE id=?').get(sourceId)!
      if (source.canceledAt || source.acceptedAt || source.projectId !== projectId ||
          teams.read(sourceId).teamChanges.findLast(c => c.kind === 'transfer')?.id !== transfer) throw Error('工作或负责人已变化，请重新安排')
      return source
    }
    function plan(brief: Brief) {
      return host.commit(() => {
        current()
        if (!members.includes(brief.ownerAgentId)) throw Error('请选择本次协作的成员')
        const agent = teams.member(brief.ownerAgentId)
        const prior = db.prepare('SELECT planId,brief FROM work_plans WHERE sourceId=? AND planKey=?').get(sourceId, brief.key)
        if (prior) {
          if (prior.brief !== JSON.stringify(brief)) throw Error('已有同名计划，请核对原安排')
          return { planId: Number(prior.planId) }
        }
        if (brief.startFrom) codeDelivery(db, projectId!, brief.startFrom)
        const { promotion } = brief
        if (promotion) {
          const origin = investigations(sourceId).find(i => i.id === promotion.runId)
          if (!origin || !String(origin.output).includes(promotion.quote)) throw Error('请摘录本工作调查中的实际证据')
          if (db.prepare('SELECT 1 FROM work_plans WHERE promotedRun=?').get(promotion.runId)) throw Error('本次调查已有提升安排')
        }
        const planId = Number(db.prepare('INSERT INTO work_plans(sourceId,planKey,brief,promotedRun,sourceTransfer,projectId) VALUES (?,?,?,?,?,?)')
          .run(sourceId, brief.key, JSON.stringify(brief), promotion?.runId ?? null, transfer, projectId).lastInsertRowid)
        log(planId, run, '计划 · ' + agent.name + (promotion ? ` · 提升自 #${sourceId} 调查：${promotion.quote}` : ''))
        return { planId }
      })
    }
    function find(planId: number) {
      const row = db.prepare(`SELECT p.* FROM work_plans p LEFT JOIN tasks t ON t.id=p.taskId
        JOIN tasks s ON s.id=p.sourceId AND s.projectId IS p.projectId WHERE p.planId=? AND (p.sourceId=? OR t.parentTaskId=?) AND p.projectId IS ? AND (t.id IS NULL OR t.projectId IS ?)`)
        .get(planId, sourceId, sourceId, projectId, projectId) as unknown as Plan | undefined
      if (!row || row.retired) throw Error('安排已撤下或不属于本工作')
      return row
    }
    async function manage(input: Action, signal: AbortSignal) {
      const row = find(input.planId)
      const { startFrom }: Brief = JSON.parse(row.brief)
      if (input.action !== 'file' || !startFrom || row.taskId) return apply(input)
      current()
      const history = await forkHistory(host.dir, codeDelivery(db, projectId!, startFrom), startFrom.runId)
      try {
        signal.throwIfAborted()
        const latest = find(input.planId)
        if (latest.taskId || latest.revision !== row.revision) throw Error('计划已调整或已建档')
        codeDelivery(db, projectId!, startFrom)
        return apply(input, { ...startFrom, root: history.root })
      } catch (error) {
        await history.discard()
        throw error
      }
    }
    function apply(input: Action, start?: CodeStart & { root: string }) {
      const { planId, action, note, targetTaskId } = input
      return host.commit(after => {
        const source = current()
        const row = find(planId)
        const brief: Brief = JSON.parse(row.brief)
        const { goal, criteria, ownerAgentId, materials = '' } = brief
        const child = row.taskId && db.prepare('SELECT * FROM tasks WHERE id=?').get(row.taskId)
        if (action === 'adjust') {
          const next = input.ownerAgentId ?? ownerAgentId
          if (!members.includes(next)) throw Error('请选择本次协作的成员')
          const agent = teams.member(next)
          let change = row.transferId
          if (row.taskId) {
            stopDispatch(row, after)
            const team = teams.read(row.taskId)
            if (team.teamChanges.findLast(c => c.kind === 'transfer')?.id !== change) throw Error('子任务已另行转交，请核对现有责任')
            const updated = host.transfer(row.taskId, { ownerAgentId: next, revision: team.teamChanges.at(-1)!.id,
              participantIds: team.participantIds.filter(id => id !== next), note }, after)
            change = updated.teamChanges.findLast(c => c.kind === 'transfer')!.id
            if (input.requirementKeys) requirements.share(sourceId, row.taskId, input.requirementKeys)
            if (note) db.prepare(`INSERT INTO board(taskId,author,kind,text,createdAt) VALUES (?,?,'note',?,?)`)
              .run(row.taskId, teams.read(sourceId).owner, `调整安排：${note}`, new Date().toISOString())
          } else {
            if (input.requirementKeys) brief.requirementKeys = [...new Set([...(brief.requirementKeys ?? []), ...input.requirementKeys])]
            if (note) brief.materials = [brief.materials, note].filter(Boolean).join('\n')
          }
          brief.ownerAgentId = next
          db.prepare(`UPDATE work_plans SET brief=?,sourceTransfer=?,transferId=?,revision=revision+1,runId=NULL WHERE planId=?`)
            .run(JSON.stringify(brief), transfer, change, planId)
          log(planId, run, `调整为 ${agent.name} 负责 · ${note ?? goal}`)
          return { planId, taskId: row.taskId }
        }
        if (action !== 'file' && action !== 'start') {
          if (action !== 'cancel' && !child) throw Error('尚未建档')
          if (action === 'merge' && (!targetTaskId || targetTaskId === row.taskId || !child || !child.parentTaskId ||
              !db.prepare(`SELECT 1 FROM tasks t LEFT JOIN work_plans p ON p.taskId=t.id WHERE t.id=? AND t.parentTaskId=?
                AND t.projectId IS ? AND t.canceledAt IS NULL AND t.archivedAt IS NULL AND t.acceptedAt IS NULL AND p.retired IS NULL`)
                .get(targetTaskId, child.parentTaskId, projectId))) throw Error('请选择同一父任务下仍在推进的另一项工作')
          stopDispatch(row, after)
          retire(row, run, { merge: '合并', detach: '脱离', cancel: '撤销安排', archive: '归档' }[action], after, action === 'merge' ? targetTaskId : undefined, note)
          if (action === 'detach') db.prepare('UPDATE tasks SET parentTaskId=NULL WHERE id=?').run(row.taskId)
          if (action === 'archive') db.prepare('UPDATE tasks SET archivedAt=? WHERE id=?').run(new Date().toISOString(), row.taskId)
          return { planId, taskId: row.taskId, withdrawn: true }
        }
        if (row.sourceTransfer !== transfer) throw Error('交接已变化，请按现况调整计划，不沿用旧分派')
        if (child && (child.archivedAt || child.canceledAt)) throw Error('子任务已归档或取消')
        if (!members.includes(ownerAgentId)) throw Error('请选择本次协作的成员')
        if (action === 'file' && !row.taskId) {
          const { promotion } = brief
          const context = [materials, promotion && `提升自工作 #${sourceId} · 调查证据：${promotion.quote}`,
            /(?:https?|file):\/\//i.test(materials) && '材料缺口：隔离环境未核实链接可读性，仅凭链接不能作为证据，缺少正文时需补充摘录。'].filter(Boolean).join('\n')
          const taskId = host.create({ goal, criteria, projectId, context }, String(db.prepare('SELECT executor FROM runs WHERE id=?').get(run)!.executor), start)
          if (!brief.related) db.prepare('UPDATE tasks SET parentTaskId=? WHERE id=?').run(source.parentTaskId ?? sourceId, taskId)
          if (promotion) host.stop(promotion.runId, after)
          if (projectId === null) db.prepare('INSERT INTO independent_choices VALUES (?)').run(taskId)
          requirements.share(sourceId, taskId, brief.requirementKeys)
          const team = teams.update(taskId, { revision: 0, ownerAgentId, participantIds: [] })
          db.prepare('UPDATE work_plans SET taskId=?,transferId=? WHERE planId=?').run(taskId, team.teamChanges[0].id, planId)
          log(planId, run, `已建档 #${taskId} · ${team.owner} · ${brief.related ? '关联工作' : source.parentTaskId ? '同级' : '子任务'}`)
          return { planId, taskId }
        }
        const { taskId, transferId } = row
        if (!taskId || !transferId) throw Error('请先建档')
        if (action === 'file' || row.runId) return { planId, taskId, runId: row.runId }
        if (brief.promotion && db.prepare("SELECT 1 FROM runs WHERE id=? AND status='running'").get(brief.promotion.runId)) {
          throw Error('原调查仍在停止中，尚未派发剩余工作')
        }
        const { id } = host.start(taskId, { agentId: ownerAgentId, transferId, requestId: `plan:${planId}:${row.revision}`,
          projectId, consultantIds: members.filter(id => id !== ownerAgentId) }, after)
        db.prepare('UPDATE work_plans SET runId=? WHERE planId=?').run(id, planId)
        log(planId, run, `已分派 · ${teams.read(taskId).owner}`)
        return { planId, taskId, runId: id }
      })
    }
    function list() {
      const source = current()
      const startFrom = source.startRunId && { taskId: source.startTaskId, runId: source.startRunId, tree: source.startTree }
      const versions = db.prepare(`SELECT d.taskId,d.id runId,d.revision tree FROM deliveries d JOIN projects p ON p.path=d.cwd
        WHERE d.taskId=? AND p.id=? AND d.revision IS NOT NULL`).all(sourceId, projectId)
      return { startFrom, versions, investigations: investigations(sourceId), requirements: requirements.read(sourceId), plans: summaries(sourceId).map(p => ({ ...p,
        deliveries: db.prepare(`SELECT d.id,d.output,d.revision FROM deliveries d JOIN tasks t ON t.id=d.taskId
          WHERE t.id=? AND t.parentTaskId=? AND d.cycle=t.cycle ORDER BY d.startedAt DESC`).all(p.taskId, sourceId)
          .map(d => ({ ...d, checks: requirementChecks(p.requirements, requirements.receipts(String(d.id))) })) })) }
    }
    function verify(input: Static<typeof proofSchema>) {
      current()
      return requirements.verify(sourceId, run, input)
    }
    function promoted(agentId: number, question: string, develop: boolean) {
      // runs.revision is empty for an unchanged checkout, but the dispatched tree is still pinned.
      return db.prepare(`SELECT json_extract(snapshot.data,'$.tree') AS tree FROM runs continuation
        JOIN runs r ON r.parentRunId=continuation.resumedFrom JOIN work_plans p ON p.promotedRun=r.id
        LEFT JOIN revisions snapshot ON snapshot.runId=r.parentRunId
        WHERE continuation.id=? AND r.agentId=? AND r.assignment=? AND (r.access IS 'develop')=?
          AND p.taskId IS NOT NULL AND p.retired IS NULL`).get(run, agentId, question, Number(develop))
    }
    return { plan, manage, list, verify, promoted }
  }
  return { summaries, origin, owner, withdraw }
}
export type PlanTools = ReturnType<ReturnType<typeof workPlans>['owner']>
