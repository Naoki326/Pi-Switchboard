import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Express } from 'express'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import type { Agent, Task } from './model.ts'
import type { Mail } from './mail.ts'
import type { Receipt } from './mail-work.ts'
import { canReview } from './board.ts'
import { requirementVersions } from './requirement-checks.ts'

const id = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
const text = Type.String({ pattern: '\\S' })
const ids = Type.Array(id, { uniqueItems: true })
const revision = Type.Union([text, Type.Null()])
const strict = { additionalProperties: false }
const delivery = { runId: text, revision }
const executor = { agentId: id, presetId: revision }
const command = Type.Union([
  Type.Object({ action: Type.Literal('start'), consultantIds: ids, ...executor }, strict),
  Type.Object({ action: Type.Literal('transfer'), ownerAgentId: Type.Union([id, Type.Null()]), note: Type.String() }, strict),
  Type.Object({ action: Type.Literal('delegate'), assignments: Type.Array(Type.Object({ ...executor, text }, strict), { minItems: 1 }) }, strict),
  Type.Object({ action: Type.Literal('stop'), runId: text }, strict),
  Type.Object({ action: Type.Literal('answer'), questionId: id, text, resume: Type.Boolean() }, strict),
  Type.Object({ action: Type.Literal('resume'), questionId: id }, strict),
  Type.Object({ action: Type.Literal('supplement'), ...delivery, ...executor, text }, strict),
  Type.Object({ action: Type.Literal('review'), ...delivery, ...executor, text }, strict),
  Type.Object({ action: Type.Literal('reject'), ...delivery, text }, strict),
  Type.Object({ action: Type.Literal('accept'), ...delivery }, strict),
  Type.Object({ action: Type.Literal('archive') }, strict),
  Type.Object({ action: Type.Literal('restore') }, strict),
])
export type WorkCommand = Static<typeof command>
const confirmation = Type.Object({ agentId: id, stamp: text, command }, strict)
export type Scope = { task: Task; agents: Agent[]; project: string; stamp: string }
type Effect = () => void
interface Host {
  find: (id: number) => Mail | undefined
  commit: <T>(write: (after: Effect[]) => T) => T
  task: (id: number) => Task | undefined
  member: (id: number) => Agent
  archive: (id: number, value: boolean, after: Effect[]) => unknown
  transfer: (task: Task, ownerAgentId: number | null, note: string, after: Effect[]) => void
  stop: (runId: string, after: Effect[]) => boolean
  answer: (id: number, body: { text: string; resume: boolean }, after: Effect[]) => string | null
  prepareAcceptance: (id: number, body: Extract<WorkCommand, { action: 'accept' }>) => Promise<() => unknown>
  reject: (id: number, body: { runId: string; revision: string | null; reason: string; requestId: string }) => unknown
  run: (task: Task, input: Extract<WorkCommand, { action: 'start' | 'supplement' | 'review' }> |
    ({ action: 'delegate' } & Extract<WorkCommand, { action: 'delegate' }>['assignments'][number]), after: Effect[]) => string
}
export function digest(value: unknown) {
  // A retried JSON request may have gone through a different serializer.
  const data = JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
  return createHash('sha256').update(data).digest('hex')
}

export function mountMailControl(app: Express, db: DatabaseSync, host: Host) {
  function source(mailId: number, taskId: number) {
    const m = host.find(mailId)
    if (!m?.work?.ids.includes(taskId) || m.fromId !== null || m.runId !== null || m.taskId !== null ||
        m.status !== 'succeeded') throw Error('请从原话题选定工作')
    host.member(m.agentId)
    return { agentId: m.agentId, work: m.work }
  }
  function scope(mailId: number, taskId: number): Scope {
    if (db.prepare('SELECT 1 FROM mail WHERE replyTo=?').get(mailId)) throw Error('已有新追问，请在最新消息重新核对')
    const task = host.task(taskId)
    if (!task) throw Error('找不到这项工作')
    const project = task.projectId && db.prepare('SELECT name,stamp FROM project_scopes WHERE id=?').get(task.projectId)
    const members = db.prepare(`SELECT a.*,p.data FROM active_agents a LEFT JOIN agent_profiles p ON p.agentId=a.id ORDER BY a.id`).all()
    // Bind the confirmation to the same work, team, permissions, questions,
    // runs and editions. Streaming progress alone must not prevent a stop.
    const runs = [...task.runs, ...task.reviews].map(r => [r.id, r.status, r.revision, r.rejectedAt, r.nextStep, r.release])
    const stamp = digest([mailId, taskId, task.projectId, project, task.workRevision, task.closedAt, task.canceledAt, task.archivedAt, task.teamChanges,
      task.board, requirementVersions(task.requirements ?? []), task.workflowStatus, runs, members])
    return { stamp, task, agents: members.map(a => host.member(Number(a.id))), project: project ? String(project.name) : '独立工作' }
  }
  function apply(task: Task, cmd: WorkCommand, after: Effect[], accept?: () => unknown): Omit<Receipt, 'signature' | 'taskId'> {
    const id = task.id
    if (cmd.action === 'archive' || cmd.action === 'restore') {
      const archive = cmd.action === 'archive'
      if (!!task.archivedAt === archive) throw Error('归档状态已变化')
      host.archive(id, archive, after)
      return { message: archive ? '已归档，不改变验收和执行状态。' : '已恢复，未启动执行。' }
    }
    if (task.canceledAt) throw Error('工作已取消，请先重新开启')
    if (task.archivedAt || task.closedAt) throw Error('工作已归档或已结束')
    if (cmd.action === 'transfer') {
      if (cmd.ownerAgentId === task.ownerAgentId) throw Error('请选择不同的负责人')
      const name = cmd.ownerAgentId ? host.member(cmd.ownerAgentId).name : '你'
      host.transfer(task, cmd.ownerAgentId, cmd.note, after)
      return { message: `负责人由${task.owner}变为${name}，未启动新执行。` }
    }
    if (cmd.action === 'stop') {
      const run = [...task.runs, ...task.reviews].find(r => r.id === cmd.runId)
      if (!run || !host.stop(run.id, after)) throw Error('该执行已结束或已请求停止')
      return { message: `已请求停止${run.executor}的执行 ${run.id.slice(0, 8)}。`, runs: [run.id] }
    }
    if (cmd.action === 'answer' || cmd.action === 'resume') {
      const entry = task.board.find(b => b.kind === 'question' && b.id === cmd.questionId)
      if (!entry || entry.continuationId || (cmd.action === 'resume' ? !entry.answer : !!entry.answer)) throw Error('请核对问题及答复状态')
      const run = host.answer(entry.id, cmd.action === 'answer' ? cmd : { text: entry.answer!, resume: true }, after)
      return { message: `问题 #${entry.id} 已答复，${run ? '已启动继续执行' : '仅记录，未启动'}。`, runs: run ? [run] : [] }
    }
    if (!canReview(db, id)) throw Error('请先处理尚未结束的执行或待答复问题')
    if (cmd.action === 'start') {
      if (cmd.agentId !== task.ownerAgentId) throw Error('请先指定实际负责人')
      return { message: `已启动${task.owner}推进。`, runs: [host.run(task, cmd, after)] }
    }
    if (cmd.action === 'delegate') {
      const members = cmd.assignments.map(a => a.agentId)
      if (new Set(members).size !== members.length) throw Error('同一成员请合并委派')
      const runs = cmd.assignments.map(a => host.run(task, { action: 'delegate', ...a }, after))
      return { message: `已委派给${members.map(i => host.member(i).name).join('、')}，负责人不变。`, runs }
    }
    const run = db.prepare('SELECT executor,revision FROM deliveries WHERE taskId=? AND id=? AND agentId IS NOT NULL').get(id, cmd.runId)
    if (!run || run.revision !== cmd.revision) throw Error('请重新核对交付和版本')
    const label = `${run.executor} 的交付 ${cmd.runId.slice(0, 8)}${cmd.revision ? ' · 版本 ' + cmd.revision.slice(0, 12) : ''}`
    if (cmd.action === 'accept') {
      if (!accept) throw Error('请重新核对交付和版本')
      accept()
      return { message: `已验收${label}，未执行上线。` }
    }
    if (cmd.action === 'reject') {
      host.reject(id, { ...cmd, reason: cmd.text, requestId: crypto.randomUUID() })
      return { message: `已退回${label}，原因已公开，未启动执行。` }
    }
    return { message: `已请${host.member(cmd.agentId).name}${cmd.action === 'review' ? '独立复核' : '补充'}${label}。`, runs: [host.run(task, cmd, after)] }
  }
  const path = '/api/mail/:mailId/work/:taskId'
  app.get(path, (req, res) => {
    const mailId = Number(req.params.mailId), taskId = Number(req.params.taskId)
    source(mailId, taskId)
    res.json(scope(mailId, taskId))
  })
  app.post(path, async (req, res) => {
    const mailId = Number(req.params.mailId), taskId = Number(req.params.taskId)
    const input: unknown = req.body
    if (!Value.Check(confirmation, input)) throw Error('请核对工作操作及目标，不接受额外授权')
    const signature = digest(input)
    const lookup = () => {
      const { agentId, work } = source(mailId, taskId)
      if (input.agentId !== agentId) throw Error('请回到原收件人的话题')
      const previous = work.receipts?.find(r => r.taskId === taskId)
      if (previous && previous.signature !== signature) throw Error('本次操作已提交，请追问后重新核对')
      return { work, previous }
    }
    const accept = input.command.action === 'accept' && !lookup().previous
      ? await host.prepareAcceptance(taskId, input.command) : undefined
    const receipt = host.commit(after => {
      const { work, previous } = lookup()
      if (previous) return previous
      const { task, stamp } = scope(mailId, taskId)
      if (stamp !== input.stamp) throw Error('工作或成员配置已变化，请重新核对')
      if (work.questionId && (input.command.action === 'answer' || input.command.action === 'resume') && work.questionId !== input.command.questionId) throw Error('请核对指定问题编号')
      const result = { taskId, signature, ...apply(task, input.command, after, accept) }
      work.receipts = [...work.receipts ?? [], result]
      db.prepare('UPDATE mail SET work=? WHERE id=?').run(JSON.stringify(work), mailId)
      return result
    })
    res.json(receipt)
  })
}
