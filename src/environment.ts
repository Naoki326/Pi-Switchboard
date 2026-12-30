import type { DatabaseSync } from 'node:sqlite'
import { deferExecution, developmentGoal, independentChoice, otherProject, workbenchProject } from './workbench-project.ts'
import { repairRequest } from './mail-work.ts'

// The classifier is pure and shared with the browser (it must not classify a
// repair request as a local lookup there either); keep the server-side entry.
export { repairRequest }

// Before independent_choices existed the originating card could omit this
// constraint. Look only at user inputs on that exact branch, never replies.
// A match can veto a grant, never trigger a repair or supply prompt content.
function legacyIndependent(db: DatabaseSync, taskId: number) {
  const chain = db.prepare(`WITH RECURSIVE branch(id,replyTo,question) AS (
    SELECT id,replyTo,question FROM mail WHERE json_extract(handoff,'$.taskId')=?
      AND fromId IS NULL AND runId IS NULL AND taskId IS NULL
    UNION SELECT m.id,m.replyTo,m.question FROM mail m JOIN branch b ON b.replyTo=m.id
      WHERE m.fromId IS NULL AND m.runId IS NULL AND m.taskId IS NULL
  ) SELECT question FROM branch`)
  for (const row of chain.iterate(taskId)) if (independentChoice(String(row.question))) return true
  return false
}

// Ordinary project attachment stays inert. Only this narrow owner-development
// path can turn an older, unscoped authorisation into a new project execution.
export function developmentProject(db: DatabaseSync, taskId: number) {
  const row = db.prepare(`SELECT t.goal,t.context,t.criteria,t.projectId,
    (SELECT note FROM team_changes WHERE taskId=t.id AND kind='transfer' ORDER BY id DESC LIMIT 1) AS handover
    FROM tasks t WHERE id=?
    AND acceptedAt IS NULL AND canceledAt IS NULL AND archivedAt IS NULL
    AND NOT EXISTS (SELECT 1 FROM independent_choices WHERE taskId=t.id)
    AND NOT EXISTS (SELECT 1 FROM workflow_tasks WHERE taskId=t.id)`).get(taskId)
  if (!row || !developmentGoal(String(row.goal), [row.context, row.criteria, row.handover].join('\n'))) return
  const project = workbenchProject(db)
  if (!project || (row.projectId !== null && row.projectId !== project.id)) return
  const target = [row.goal, row.context, row.criteria, row.handover].join('\n')
  if (otherProject(db, target, project.id) || legacyIndependent(db, taskId)) return
  return project
}

export function attachDevelopment(db: DatabaseSync, taskId: number, projectId: number) {
  if (developmentProject(db, taskId)?.id !== projectId) throw Error('开发目标或登记项目已变化')
  db.prepare('UPDATE tasks SET projectId=? WHERE id=? AND projectId IS NULL').run(projectId, taskId)
}

export function noRestart(text: string) {
  return deferExecution(text) || /(?:只|仅).{0,4}(?:关联|挂|补|记录|答复|绑定|修复|修好|解阻)/.test(text)
}

export function repairResume(request: string) {
  const text = request.replace(/《[^》]+》/g, '')
  if (noRestart(text)) return false
  // Attaching a project alone is not a request to run a model.
  return /修好|修复|修一下|解决|纠正|改正|解阻|继续|接续|接着|启动|恢复|推进|重启|唤醒/.test(text)
}

// Preserve the original question, even if several ask_human calls were joined
// together. Only a question made entirely of environment clauses can be closed.
const location = /(?:项目|仓库|代码库|源码|代码|工作区|工程|开发环境).{0,10}(?:路径|入口|地址|位置|目录|链接|在哪|哪里|权限|关联|绑定)|(?:关联|绑定|挂上|挂载|指定|提供|选择|确认|告诉).{0,10}(?:项目|仓库|代码库|源码|工作区|开发环境)(?:名称|编号|信息|访问方式|地址|ID|吗|呢|入口|路径|目录|权限|链接|以继续开发)?$|(?:缺少|没有|无|需要).{0,10}(?:项目|仓库|代码|文件|读写|开发|测试)工具|(?:没有|缺少|无法使用).{0,6}(?:文件|代码|读写).{0,6}(?:工具|权限)|(?:未关联|无法访问|看不到|缺少|缺失|未提供).{0,5}(?:项目|代码|源码|仓库|入口|路径)/
const environmentWords = new RegExp([
  '(?:pi[- ]?)?switchboard|工作台|开发环境|独立工作|工作区|工作目录|源代码|代码库|仓库|代码|源码|项目|工程|文件',
  '本地|本机|根目录|目录|路径|入口|地址|位置|链接|编号|名称|信息|ID|工具|权限|访问方式|读写|测试|编译|访问',
  '挂载|挂上|关联|绑定|未能|还没|尚未|未|现在|目前|当前|本次|这里|这项|这份|这个|工作|任务|环境',
  '缺失|缺少|没有|无法|不能|不到|看不到|找不到|使用|提供|选择|确认|指定|告诉|给出|需要|继续|推进|开发|操作|切换',
  '帮助|帮|麻烦|请问|请|能否|一下|一个|正确|对应|实际|所在|相关|自身|直接|已经|以便|这样|可以|还|就|才|能|需',
  '我|你|您|给|将|把|到|的|是|在|什么|哪儿|哪个|哪里|哪|吗|呢|或|者|和|与|及|无|[\\s/]',
].join('|'), 'gi')

export function environmentBlock(text: string) {
  const clauses = text.split(/[、，,。！!？?；;\n]|同时|以及|并且|另外|还需要|还请|并(?!行)|还要/).map(c => c.trim()).filter(Boolean)
  if (!clauses.some(c => location.test(c))) return 'none'
  // Match the whole clause against environment vocabulary, not just its
  // start/end. Unknown words (even another kind of “地址”) need a decision.
  const safe = clauses.every(c => !c.replace(environmentWords, ''))
  return safe ? 'environment' : 'mixed'
}

// Show only remaining questions when the model asked several at once.
// Keep ambiguous clauses intact and leave the original board text for audit.
export function remainingQuestion(text: string) {
  return text.split(/(?<=[。？！!?；;])|\n|[，,](?=同时|还请|是否|另外|并)|并(?=确定|确认|决定|选择|说明|告知)|(?<=入口|路径|目录|仓库)(?:和|与|及)/)
    .filter(c => c.trim() && environmentBlock(c) !== 'environment').join('\n').trim() || text
}

// Freeze what will be approved. A later turn, transfer or competing answer
// must not redirect an already-open approval to a new question or owner.
export type Repair = { taskId: number; projectId: number; runId: string; questionId: number; resume: boolean }
export function repairPlan(db: DatabaseSync, taskId: number, resume: boolean, request?: string): Repair | undefined {
  const project = developmentProject(db, taskId)
  if (!project || (request && otherProject(db, request, project.id))) return
  const row = db.prepare(`SELECT r.id,b.id AS questionId,b.text FROM runs r
    JOIN pending_questions b ON b.runId=r.id AND b.taskId=r.taskId
    JOIN active_agents a ON a.id=r.agentId
    JOIN team_changes c ON c.id=r.transferId AND c.agentId=r.agentId AND c.taskId=r.taskId
    WHERE r.taskId=? AND r.status='succeeded' AND r.collaborate=1 AND r.parentRunId IS NULL
    AND r.cwd IS NULL AND r.access IS NULL AND r.question IS NULL AND r.sourceRunId IS NULL
    AND r.id=(SELECT id FROM runs WHERE taskId=r.taskId AND parentRunId IS NULL ORDER BY rowid DESC LIMIT 1)
    AND c.id=(SELECT max(id) FROM team_changes WHERE taskId=r.taskId AND kind='transfer')
    AND NOT EXISTS (SELECT 1 FROM runs WHERE taskId=r.taskId AND status='running')
    AND NOT EXISTS (SELECT 1 FROM pending_rounds WHERE taskId=r.taskId)
    AND b.remainingQuestion IS NULL AND NOT EXISTS (SELECT 1 FROM runs WHERE replyTo=b.id)`).get(taskId)
  if (!row) return
  const block = environmentBlock(String(row.text))
  if (block === 'none') return
  const other = db.prepare('SELECT 1 FROM pending_questions WHERE taskId=? AND id<>?').get(taskId, row.questionId)
  return { taskId, projectId: project.id, runId: String(row.id), questionId: Number(row.questionId),
    resume: resume && block === 'environment' && !other }
}

// Undefined is an ordinary answer (retain its old scope, including null).
// null is an obsolete/invalid development grant; never fall back to running
// a model in the old empty environment in that case.
export function answerProject(db: DatabaseSync, runId: string) {
  const row = db.prepare(`SELECT t.id,t.goal,t.context,t.criteria,
    r.id=(SELECT id FROM runs WHERE taskId=t.id AND parentRunId IS NULL ORDER BY rowid DESC LIMIT 1) AS latest
    FROM runs r JOIN tasks t ON t.id=r.taskId WHERE r.id=? AND r.status='succeeded'
    AND r.cwd IS NULL AND r.access IS NULL AND r.collaborate=1 AND r.transferId IS NOT NULL
    AND r.parentRunId IS NULL AND r.question IS NULL AND r.sourceRunId IS NULL
    AND NOT EXISTS (SELECT 1 FROM independent_choices WHERE taskId=t.id)
    AND NOT EXISTS (SELECT 1 FROM workflow_tasks WHERE taskId=t.id)`).get(runId)
  if (!row || !developmentGoal(String(row.goal), row.context + '\n' + row.criteria) || legacyIndependent(db, Number(row.id))) return
  return row.latest ? developmentProject(db, Number(row.id)) ?? null : null
}
