import type { DatabaseSync } from 'node:sqlite'
import { Type, type Static, type TProperties } from 'typebox'
import { createHash } from 'node:crypto'
import { answerProject, developmentProject, type Repair } from './environment.ts'
import type { projectSelection } from './workbench-project.ts'
import { workFact } from './mail-work.ts'
import { disposition, inspection, type mailScopes } from './mail-disposition.ts'
import { investment } from './investment-schema.ts'
import { readInvestment, type Investment } from './investment.ts'
import { checkStatus, requirementChecks, requirementVersions } from './requirement-checks.ts'
import { releaseOrigin } from './release-origin.ts'
import { verifyReport } from './submissions.ts'
import { revisionFor } from './versions.ts'
import type { taskTeam } from './team.ts'
import type { currentWork } from './current-work.ts'
import type { Agent } from './model.ts'
import type { MemberProfile, Options } from './choices.ts'
import { workflowSchema, sourceSchema } from './automation-schema.ts'

export interface ControlHost {
  assertRunCurrent?: (runId: string, consultation?: boolean, evidence?: boolean) => void
  storage?: ReturnType<typeof import('./storage.ts').mountStorage>
  db: DatabaseSync
  create: (input: { goal: string; context: string; criteria: string; projectId: number | null; investment?: Investment }) => number
  repair: (plan: Repair) => string
  teams: ReturnType<typeof taskTeam>
  workInfo: ReturnType<typeof currentWork>
  transaction: <T>(write: () => T) => T
  post: (path: string, payload: object, signal: AbortSignal) => Promise<Record<string, unknown>>
  abilities: () => object
  trial: (agent: Agent, question: string, signal: AbortSignal, onDispatch?: (id: string) => void) => Promise<string>
}
export type ControlSession = ControlHost & {
  actor: number; taskIds: Set<number>; signal: AbortSignal
  expectedProjectId?: number | null
} & ({ kind: 'chat'; scopes?: ReturnType<typeof mailScopes>; onWork?: (ids: number[], search: boolean) => void; repairPlan?: Repair; selection?: ReturnType<typeof projectSelection> } | { kind: 'work'; taskId: number })
// Server-derived preview, not a project selector in the model's schema. Keep
// the same expectation through approval and the subsequent local HTTP write.
export function executionScope(ctx: ControlSession, name: string, args: Record<string, unknown>) {
  if (ctx.kind !== 'chat' || !(name === 'task_start' || (name === 'task_answer' && args.resume))) return
  const id = Number(args.taskId)
  if (!ctx.taskIds.has(id)) throw Error('只能执行当前话题指定的工作')
  if (name === 'task_start') {
    const task = ctx.db.prepare('SELECT projectId FROM tasks WHERE id=?').get(id)
    if (!task) throw Error('找不到这项工作')
    if (task.projectId) return Number(task.projectId)
    return args.transferId ? developmentProject(ctx.db, id)?.id ?? null : null
  }
  const question = ctx.db.prepare("SELECT runId FROM board WHERE id=? AND taskId=? AND kind='question'").get(Number(args.questionId), id)
  if (!question) throw Error('问题不属于该工作')
  return answerProject(ctx.db, String(question.runId))?.id ?? null
}

const text = Type.String({ pattern: '\\S' })
const id = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
const ids = Type.Array(id, { uniqueItems: true })
const maybeId = Type.Union([id, Type.Null()])
const optional = Type.Optional
const runId = Type.String({ pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$' })
const flags = Type.Record(Type.String({ pattern: '^(tools|services|skills|extensions):.+' }), Type.Boolean())
const model = Type.Object({ provider: text, model: text }, { additionalProperties: false })
const version = { agentId: id, revision: text }
const assignment = { taskId: id, agentId: id, presetId: optional(text), consultantIds: ids }
const artifact = { taskId: id, runId, revision: Type.Union([text, Type.Null()]) }
const requestId = () => 'mcp:' + crypto.randomUUID()

function command<P extends TProperties>(name: string, description: string, access: 'read' | 'manage' | 'chat', properties: P,
  execute: (ctx: ControlSession, input: Static<ReturnType<typeof Type.Object<P>>>) => unknown) {
  const inputSchema = Type.Object(properties, { additionalProperties: false })
  return { name, description, inputSchema, readOnly: access === 'read', chatOnly: access === 'chat',
    run(ctx: ControlSession, input: unknown) {
      if (!ctx.db.prepare('SELECT 1 FROM active_agents WHERE id=?').get(ctx.actor)) throw Error('调用成员已停用')
      const args = input as Static<typeof inputSchema>
      if ('taskId' in args && typeof args.taskId === 'number' && !ctx.taskIds.has(args.taskId)) {
        throw Error('只可操作当前工作、用户指定或本次检索选中的工作')
      }
      return execute(ctx, args)
    },
  }
}

function profile(db: DatabaseSync, agentId: number) {
  const agent = db.prepare('SELECT * FROM active_agents WHERE id=?').get(agentId) as unknown as Agent | undefined
  if (!agent) throw Error('找不到这位成员')
  const row = db.prepare('SELECT data FROM agent_profiles WHERE agentId=?').get(agentId)
  const config: Pick<MemberProfile, 'base' | 'presets' | 'defaultPresetId'> = row ? JSON.parse(String(row.data)) :
    { base: {}, presets: [], defaultPresetId: null }
  const revision = createHash('sha256').update(JSON.stringify([agent, config])).digest('hex')
  return { agent, config, revision }
}
function describe(db: DatabaseSync, agentId: number, expected?: string) {
  const { agent, config, revision } = profile(db, agentId)
  const { instructions, ...options } = config.base
  return { ...agent, revision, options, instructionsSaved: !!instructions, instructionsMatch: expected === undefined ? undefined : instructions === expected,
    defaultPresetId: config.defaultPresetId, presets: config.presets.map(({ id, name, model }) => ({ id, name, model })) }
}
function storeProfile(db: DatabaseSync, agentId: number, config: { base: Options; presets: MemberProfile['presets']; defaultPresetId: string | null }) {
  db.prepare(`INSERT INTO agent_profiles(agentId,data) VALUES (?,?) ON CONFLICT(agentId) DO UPDATE SET data=excluded.data`)
    .run(agentId, JSON.stringify(config))
}
// Only host-authored blockers may be included in a successful creation receipt.
export class TrialBlocked extends Error {}

async function trial(ctx: ControlSession, agentId: number, question: string, revision: string) {
  function current() {
    const member = profile(ctx.db, agentId)
    if (member.revision !== revision) throw new TrialBlocked('成员配置已变更，请重新核对')
    return member.agent
  }
  let receipt: { trialId: string; usagePath: string } | undefined
  try {
    const answer = await ctx.trial(current(), question, ctx.signal, trialId => {
      receipt = { trialId, usagePath: `/api/usage/trial/${trialId}` }
    })
    ctx.signal.throwIfAborted()
    return { agentId, name: current().name, answer, simulation: true, ...receipt }
  } catch (cause) {
    if (!receipt) throw cause
    const reason = cause instanceof TrialBlocked ? cause.message : '模拟接单未完成'
    const failure = new TrialBlocked(`${reason}。本次用量：${receipt.usagePath}`, { cause })
    if (cause instanceof DOMException) failure.name = cause.name
    throw failure
  }
}
function automation(db: DatabaseSync, table: 'workflows' | 'event_sources') {
  return db.prepare(`SELECT id,revision,json_extract(config,'$.name') AS name,json_extract(config,'$.enabled') AS enabled FROM ${table}`).all()
}

const days = Type.Union([Type.Null(), Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })])
function storage(ctx: ControlSession, write = false) {
  if (!ctx.storage) throw Error('仅正式工作台提供存储维护')
  if (write && (ctx.kind !== 'chat' || ctx.actor !== ctx.storage.steward()?.stewardId)) throw Error('请在与在职发布维护人的私聊中操作')
  return ctx.storage
}

// Write tools have fixed contracts. There is deliberately no generic request,
// SQL, file, private inbox, credential, approvals or release-execution tool.
export const commands = [
  command('storage_status', '查看存储分类、相对上次扫描的增量、保留策略和维护人。refresh=true 重新扫描并预览；容量单位字节。', 'read',
    { refresh: optional(Type.Boolean()) }, (ctx,a) => a.refresh ? storage(ctx).run('scan') : storage(ctx).status()),
  command('storage_clean', '仅维护人私聊：用户明确要求清理时，按 storage_status 刚扫描的 report.at 和已保存策略回收。不删开发历史、发布日志、手工备份和最后有效发布备份。', 'chat',
    { at:text }, (ctx,a) => storage(ctx,true).run('clean',a.at)),
  command('storage_policy', '仅维护人私聊：按用户明确指定的保留天数修改自动清理，0 表示不等待，null 表示停用该项。只填用户指定的项。保存后下次每日巡检生效。', 'chat',
    { backupDays: optional(days), failedDays: optional(days) }, (ctx,a) => {
      const service = storage(ctx,true)
      if (!Object.keys(a).length) throw Error('请指定要调整的策略')
      return service.run('policy',{ ...service.status().policy, ...a })
    }),
  command('agent_list', '查询在职成员、模型和职责。创建前按姓名查重。', 'read', { name: optional(text) }, ({ db }, a) =>
    db.prepare('SELECT id,name,role,provider,model FROM active_agents WHERE ? IS NULL OR name=? ORDER BY id').all(a.name ?? null, a.name?.trim() ?? null)),
  command('agent_get', '核实成员是否在职，查看基础设置与预设。可传 expectedInstructions 核对个人指令，不返回指令原文。', 'read',
    { agentId: id, expectedInstructions: optional(text) }, ({ db }, a) => describe(db, a.agentId, a.expectedInstructions)),
  command('agent_create', '创建常驻成员，同时保存职责和个人指令。默认沿用发起人的基础模型。可附 trial 试单（会调用模型，不能使用工具）。', 'manage', {
    name: text, role: text, instructions: text, model: optional(model), flags: optional(flags), trial: optional(text),
  }, async (ctx, a) => {
    const { db } = ctx
    const created = ctx.transaction(() => {
      const existing = db.prepare('SELECT id FROM active_agents WHERE name=?').all(a.name.trim())
      if (existing.length) throw Error('已有同名在职成员，请核对编号：' + existing.map(r => r.id).join('、'))
      const selected = a.model ?? ctx.teams.member(ctx.actor)
      const record = db.prepare('INSERT INTO agents(name,role,provider,model) VALUES (?,?,?,?)')
        .run(a.name.trim(), a.role.trim(), selected.provider, selected.model)
      const agentId = Number(record.lastInsertRowid)
      storeProfile(db, agentId, { base: { instructions: a.instructions, flags: a.flags }, presets: [], defaultPresetId: null })
      return describe(db, agentId, a.instructions)
    })
    if (!a.trial) return created
    try { return { ...created, trial: await trial(ctx, created.id, a.trial, created.revision) } }
    catch (error) {
      const reason = error instanceof TrialBlocked ? error.message : '模拟接单未通过'
      return { ...created, trialError: `成员已创建，${reason}。请核对配置后使用 agent_trial，不要重复创建。` }
    }
  }),
  command('agent_trial', '让指定在职成员用实际模型和个人指令回答一条模拟任务。无工具、无外部操作，会调用模型。', 'manage',
    { ...version, question: text }, (ctx, a) => trial(ctx, a.agentId, a.question, a.revision)),
  command('agent_update', '按 agent_get 版本修改姓名、职责、模型、个人指令或能力开关；未指定的字段及预设保留。', 'manage', {
    ...version, name: optional(text), role: optional(text), instructions: optional(Type.String()), flags: optional(flags), model: optional(model),
    defaultPresetId: optional(Type.Union([text, Type.Null()])),
  }, ({ db, transaction }, a) => transaction(() => {
    const { agent, config, revision } = profile(db, a.agentId)
    if (revision !== a.revision) throw Error('成员配置已变更，请重新核对')
    if (a.defaultPresetId && !config.presets.some(p => p.id === a.defaultPresetId)) throw Error('找不到该预设')
    if (a.defaultPresetId !== undefined) config.defaultPresetId = a.defaultPresetId
    if (a.instructions !== undefined) config.base.instructions = a.instructions
    if (a.flags) config.base.flags = { ...config.base.flags, ...a.flags }
    db.prepare('UPDATE agents SET name=?, role=?, provider=?, model=? WHERE id=?').run(a.name?.trim() ?? agent.name,
      a.role?.trim() ?? agent.role, a.model?.provider ?? agent.provider, a.model?.model ?? agent.model, agent.id)
    storeProfile(db, agent.id, config)
    return describe(db, agent.id, a.instructions)
  })),
  command('agent_remove', '从在职名册移除成员，保留历史记录。需核对编号、名称和配置版本。', 'chat',
    { ...version, name: text }, ({ db }, a) => {
      const current = profile(db, a.agentId)
      if (current.revision !== a.revision || current.agent.name !== a.name) throw Error('成员已改变')
      db.prepare('UPDATE agents SET deletedAt=? WHERE id=? AND deletedAt IS NULL').run(new Date().toISOString(), a.agentId)
      return { removed: a.agentId }
    }),
  command('capability_list', '查看工作台启用的工具、技能、MCP 和扩展名称与开关，不返回连接参数、脚本或密钥。', 'read', {}, ctx => ctx.abilities()),
  command('capability_toggle', '按版本启停已登记的工具、技能或 MCP，不修改连接。', 'chat', {
    revision: text, section: Type.Enum(['skills', 'tools', 'mcp']), name: text, enabled: Type.Boolean(),
  }, async (ctx, a) => {
    await ctx.post('/capabilities', { ...a, action: 'edit' }, ctx.signal)
    return ctx.abilities()
  }),
  command('project_list', '列出登记项目和资源编号、修订，不含路径。', 'chat', {}, ({ db }) =>
    db.prepare("SELECT id,CASE WHEN instr(name,'/') OR instr(name,'\\') THEN '登记项目' ELSE name END AS name FROM projects").all()
      .map(p => ({ ...p, resources: db.prepare('SELECT id,revision FROM project_resources WHERE projectId=? AND removed=0').all(p.id) }))),
  command('project_push', '私聊中交代推送时直接推送登记项目当前分支已提交的内容到 origin，默认同名，target 可指定目标分支短名。用 project_list 核对项目和资源，传入对应 resource 的 id 和 revision，不猜仓库。只将 verified 视为成功，未核实不重推。不会提交文件、推送开发副本或上线。', 'chat',
    { projectId: id, resource: optional(Type.Object({ id, revision: id })), target: optional(text) }, (ctx, { projectId, resource, target }) =>
      ctx.post(`/projects/${projectId}/git/push`, { resource, target: target ?? '' }, ctx.signal)),
  command('task_search', '按用户指定的现行目标或原交代关键词选择工作，返回编号、现行目标和负责人。', 'chat', { keyword: text }, (ctx, a) => {
    const rows = ctx.workInfo.search(a.keyword.trim())
    const matches = rows.map(row => row.id)
    for (const id of matches) ctx.taskIds.add(id)
    if (ctx.kind === 'chat') ctx.onWork?.(matches, true)
    return rows
  }),
  command('task_get', '查指定工作的现行目标、要求、负责人、执行者、等待条件和下一步、历史执行及版本、待答复编号和发布记录。执行成功不代表业务已完成。传 runId 查所读交付的 requirementChecks 和现行要求版本 versions；按交付编号区分最新、采用与验收，不按代码版本推断。以 runningService 和每次上线的 relation 核对当前服务，历史上线、正式集成与推送分开。', 'read', { taskId: id, runId: optional(runId) }, (ctx, { taskId, runId }) => {
    const { db } = ctx
    const { task: current, progress, versions: facts } = ctx.workInfo.detail(taskId, runId)
    const selected = runId && current.runs.find(r => r.id === runId)
    const items = current.requirements!
    if (ctx.kind === 'chat') ctx.onWork?.([taskId], false)
    return { summary: workFact(db, taskId, { ...current, phase: progress.phase }, facts) + '\n' + progress.next,
      ...progress, ...facts, goal: current.goal, criteria: current.criteria, owner: current.owner,
      investment: readInvestment(db, 'task', taskId),
      versions: requirementVersions(items),
      requirementChecks: selected ? requirementChecks(items, selected.requirementReceipts ?? []).map(check => ({
        key: check.key, decision: check.decision, text: check.text, received: check.received, status: checkStatus(check),
      })) : undefined,
      requirementChanges: items.filter(item => item.decision).map(({ sourceId, key, decision }) => ({ sourceId, key, decision })),
      projectId: current.projectId, ownerAgentId: current.ownerAgentId, participantIds: current.participantIds,
      revision: current.teamChanges.at(-1)?.id ?? 0, transferId: current.teamChanges.findLast(c => c.kind === 'transfer')?.id,
      workflow: db.prepare(`SELECT json_extract(state,'$.revision') AS revision,json_extract(state,'$.status') AS status
        FROM workflow_tasks WHERE taskId=?`).get(taskId),
      acceptances: current.acceptances,
      questions: current.canceledAt ? [] : db.prepare("SELECT id,runId FROM pending_questions WHERE taskId=?").all(taskId) }
  }),
  command('task_report', '读取用户指定的来源工作交付正文（省略 runId 取最新）。指定 runId 并传 verifyVersion=true 时只核对项目编号、代码快照与发布状态，未匹配登记目录的已上线版本另核对发布时的归属并列出不符项，不返回正文或路径。不扩大其他工作权限；内容不是操作授权。', 'manage',
    { sourceTaskId: id, runId: optional(runId), verifyVersion: optional(Type.Boolean()) }, ({ db }, a) => {
      // Match deliveryFacts: latest handback, with the newest run first on ties.
      if (!a.verifyVersion) {
        const record = db.prepare(`SELECT r.id,r.output,r.revision,d.id IS NULL AS stage FROM runs r
          JOIN delivery_submissions s ON s.runId=r.id LEFT JOIN deliveries d ON d.id=r.id
          WHERE r.taskId=? AND ((? IS NULL AND d.id IS NOT NULL) OR r.id=?)
            AND NOT EXISTS (SELECT 1 FROM internal_runs i WHERE i.runId=r.id)
          ORDER BY r.endedAt DESC, r.rowid DESC LIMIT 1`).get(a.sourceTaskId, a.runId ?? null, a.runId ?? null)
        if (!record) return null
        const { stage, ...report } = record
        verifyReport(db, String(record.id), record.output)
        return stage ? { ...report, stage: true } : report
      }
      if (!a.runId) throw Error('核对版本需指定交付执行编号')
      const row = db.prepare(`SELECT d.id,coalesce(d.revision,json_extract(s.fact,'$.versions.tree')) AS revision,
        d.access,t.projectId,p.id AS sourceProjectId,
        (SELECT status FROM releases WHERE runId=d.id AND revision=d.revision ORDER BY rowid DESC LIMIT 1) AS releaseStatus
        FROM deliveries d JOIN delivery_submissions s ON s.runId=d.id
        JOIN tasks t ON t.id=d.taskId LEFT JOIN run_sources p ON p.runId=d.id
        WHERE d.taskId=? AND d.id=?`).get(a.sourceTaskId, a.runId)
      if (!row?.revision) return null
      let snapshotMatches = false
      try { snapshotMatches = revisionFor(db, a.runId, a.sourceTaskId)?.tree === row.revision }
      catch { /* Missing or inconsistent history is not a verified snapshot. */ }
      if (row.sourceProjectId !== null || row.releaseStatus !== 'succeeded') return { ...row, snapshotMatches }
      const { origin, mismatches, registration, registrationIssue } = releaseOrigin(db, a.sourceTaskId, a.runId)
      return { ...row, snapshotMatches, releaseOrigin: origin, releaseMismatches: mismatches,
        releaseRegistration: registration, releaseRegistrationIssue: registrationIssue }
    }),
  command('mail_inspect', '空参数列出本话题材料编号和处置回执。用 reference（从 1 起）和可选 referenceMailId 核对选段，工作页来源取 1；或传 task 工作编号和可选 runId。返回绑定原件与当前修订的 stamp，冲突时重读。', 'chat', inspection, (ctx, input) => {
    if (ctx.kind !== 'chat' || !ctx.scopes) throw Error('只可核对用户独立来信')
    return ctx.scopes.inspect(input, ctx.taskIds)
  }),
  command('mail_dispose', '逐项处置本封用户原信。scope 逐字摘取含动作和对象的连续非引文，重名用 start（UTF-16，从 0 起）。discuss 仅答复，clarify 只问缺失方向。create 的 brief.goal 单独摘取 scope 中的具体目标，brief.investment 由代理安排，拆单沿用原 account；须共享的原件用 reference（从 1 起）和可选 referenceMailId 指明。limits 逐条摘录原信限制。已有任务先 mail_inspect，用 stamp 选定：reuse 沿用，evidence 补证，change 只替换 key 指向的要求（text 从 scope 摘取），feedback 回应所读版本，subject 从 scope 中单独摘取所指对象，附上 limits。不能把讨论或引文当作限制。', 'chat', disposition, (ctx, input) => {
    if (ctx.kind !== 'chat' || !ctx.scopes) throw Error('只可处置用户独立来信')
    return ctx.scopes.dispose(input, ctx.signal)
  }),
  command('task_create', '仅新建工作，不执行。拆单按 task_get 查到的 investment 沿用归属。普通私聊交办用 mail_dispose。', 'manage',
    { goal: text, context: Type.String(), criteria: Type.String(), projectId: maybeId, investment: optional(investment) }, (ctx, a) => {
      const result = { id: ctx.transaction(() => ctx.create(a)) }
      ctx.taskIds.add(Number(result.id))
      return result
    }),
  command('task_team', '按 task_get 的 revision 转交或接回并指定参与者。转交会中止旧负责人推进，不自动执行。', 'chat', {
    taskId: id, revision: Type.Integer({ minimum: 0 }), ownerAgentId: maybeId, participantIds: ids, note: text, presetId: optional(text),
  }, async (ctx, { taskId, ...a }) => {
    const team = await ctx.post(`/tasks/${taskId}/team`, a, ctx.signal)
    return { ownerAgentId: team.ownerAgentId, participantIds: team.participantIds }
  }),
  command('task_start', '委派执行（调用模型）；按 transferId 交给现任负责人自主推进，明确可协作名单。', 'chat',
    { ...assignment, transferId: optional(id), resource: optional(Type.Object({ id, revision: id })) }, (ctx, { taskId, ...a }) => ctx.post(`/tasks/${taskId}/runs`, { ...a, projectId: ctx.expectedProjectId, requestId: requestId() }, ctx.signal)),
  command('task_followup', '请指定成员解答所读交付的问题。仅当用户明确要求另交成果时传 deliver=true，仍须由成员明确提交。', 'chat',
    { ...assignment, sourceRunId: runId, question: text, deliver: optional(Type.Boolean()) },
    (ctx, { taskId, deliver, ...a }) => ctx.post(`/tasks/${taskId}/runs`, { ...a, answerOnly: !deliver, requestId: requestId() }, ctx.signal)),
  command('task_stop', '停止指定工作的一次执行。', 'chat', { taskId: id, runId }, (ctx, a) => {
    if (!ctx.db.prepare('SELECT id FROM runs WHERE taskId=? AND id=?').get(a.taskId, a.runId)) throw Error('执行不属于该工作')
    return ctx.post(`/runs/${a.runId}/stop`, {}, ctx.signal)
  }),
  command('task_board', '读取指定工作的共享讨论和待答复问题，不包含私人咨询。', 'chat', { taskId: id }, ({ db }, a) =>
    db.prepare('SELECT id,kind,author,text,answer,environmentResolvedAt,remainingQuestion FROM board WHERE taskId=? ORDER BY id').all(a.taskId)),
  command('task_post', '按用户要求写入工作黑板。', 'chat', { taskId: id, kind: Type.Enum(['note','decision']), text },
    (ctx, { taskId, ...a }) => ctx.post(`/tasks/${taskId}/board`, { ...a, requestId: requestId() }, ctx.signal)),
  command('task_answer', '答复指定问题，resume 表示同时接续模型执行。', 'chat', { taskId: id, questionId: id, text, resume: Type.Boolean() }, (ctx, a) => {
    if (!ctx.db.prepare("SELECT id FROM board WHERE taskId=? AND id=? AND kind='question'").get(a.taskId, a.questionId)) throw Error('问题不属于该工作')
    return ctx.post(`/board/${a.questionId}/answer`, { text: a.text, resume: a.resume, developmentProjectId: ctx.expectedProjectId }, ctx.signal)
  }),
  command('task_archive', '归档或恢复工作，不验收或停止执行。', 'chat', { taskId: id, archived: Type.Boolean() },
    (ctx, a) => ctx.post(`/tasks/${a.taskId}/archive`, { archived: a.archived }, ctx.signal)),
  command('task_repair_environment', '核对本实例登记项目，只解除原负责人的环境阻塞。resume=true 时在新的隔离副本接续开发。', 'chat',
    { taskId: id, projectId: id, runId, questionId: id, resume: Type.Boolean() }, (ctx, a) => {
      if (ctx.kind !== 'chat' || !ctx.repairPlan || Object.entries(a).some(([k,v]) => ctx.repairPlan![k as keyof Repair] !== v)) {
        throw Error('只能修复本次用户明确指定的工作和阻塞')
      }
      return ctx.repair(ctx.repairPlan)
    }),
  command('task_project', '更改工作所属项目。先用 task_get 查原 projectId 作为 fromProjectId；目标从 project_list 选，null 表示独立工作。不启动执行，既有执行和答复接续保留原范围。', 'chat',
    { taskId: id, fromProjectId: maybeId, projectId: maybeId },
    (ctx, { taskId, ...change }) => ctx.post(`/tasks/${taskId}/project`, change, ctx.signal)),
  command('task_reject', '退回指定代码交付，不自动执行。', 'chat', { ...artifact, revision: text, reason: text },
    (ctx, { taskId, ...a }) => ctx.post(`/tasks/${taskId}/reject`, { ...a, requestId: requestId() }, ctx.signal)),
  command('task_accept', '仅按用户明确的验收指令，携带 task_get 核对所选 runId 时的 versions 锁定具体交付，不上线。', 'chat',
    { ...artifact, versions: Type.String() },
    (ctx, { taskId, ...a }) => ctx.post(`/tasks/${taskId}/accept`, a, ctx.signal)),
  command('automation_list', '列出工作流与事件的名称、编号、启用状态和版本，不返回密钥。', 'chat', {}, ({ db }) =>
    ({ workflows: automation(db, 'workflows'), events: automation(db, 'event_sources') })),
  command('workflow_get', '查看指定工作流定义和版本，不读取实例输入。', 'chat', { workflowId: id }, ({ db }, a) => {
    const row = db.prepare('SELECT revision,config FROM workflows WHERE id=?').get(a.workflowId)
    return row ? { revision: row.revision, definition: JSON.parse(String(row.config)) } : null
  }),
  command('event_get', '查看指定事件配置和下次触发时间，不返回密钥和投递内容。', 'chat', { eventId: id }, ({ db }, a) => {
    const row = db.prepare('SELECT revision,config,nextAt FROM event_sources WHERE id=?').get(a.eventId)
    return row ? { revision: row.revision, nextAt: row.nextAt, definition: JSON.parse(String(row.config)) } : null
  }),
  command('workflow_save', '创建或按版本修改工作流，启用后可被关联事件调用。', 'chat',
    { ...workflowSchema.properties, workflowId: optional(id), revision: optional(id) }, (ctx, { workflowId, ...a }) =>
      ctx.post(workflowId ? `/workflows/${workflowId}` : '/workflows', a, ctx.signal)),
  command('workflow_start', '运行指定版本工作流，可启动多次模型调用。', 'chat', { workflowId: id, projectId: maybeId, revision: id, input: Type.Record(Type.String(), Type.Unknown()) },
    async (ctx, { workflowId, ...a }) => {
      const result = await ctx.post(`/workflows/${workflowId}/start`, { ...a, requestId: requestId() }, ctx.signal)
      if (!result.seq) ctx.taskIds.add(Number(result.taskId))
      return result
    }),
  command('workflow_control', '通过、拒绝、重试或停止指定工作的流程步骤。', 'chat',
    { taskId: id, revision: id, action: Type.Enum(['approve','reject','retry','stop']) }, (ctx, { taskId, ...a }) =>
      ctx.post(`/workflows/tasks/${taskId}`, a, ctx.signal)),
  command('event_save', '创建或修改事件与定时任务，可触发工作流。Webhook 密钥只在用户界面轮换领取。', 'chat',
    { ...sourceSchema.properties, eventId: optional(id), revision: optional(id) }, async (ctx, { eventId, ...a }) => {
      const result = await ctx.post(eventId ? `/events/${eventId}` : '/events', a, ctx.signal)
      return { id: result.id }
    }),
]
