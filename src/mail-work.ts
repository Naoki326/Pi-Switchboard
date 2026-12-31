import type { DatabaseSync } from 'node:sqlite'
import type { Mail } from './mail.ts'
import type { Release, ServiceVersion } from './model.ts'

// Only user questions on this reply chain can select work. A model's answer
// (or a neighbouring conversation) must never expand the next lookup.
const reference = /(?<![\w/#＃])[#＃]\s*([0-9０-９]+)(?![\w])/g
function numbers(question: string) {
  question = question.replace(/(工作|任务)\s*(?:编号|号|ID)\s*[:：]?\s*([0-9０-９]+)(?![\w０-９])/gi, '$1 #$2')
  const ids = new Set<number>()
  let lastEnd = 0
  let other = false
  for (const match of question.matchAll(reference)) {
    const before = question.slice(0, match.index)
    const after = question.slice(match.index + match[0].length)
    // Carry the qualifier through a list (GitHub Issue #2、#3), not
    // through a new sentence or an explicitly qualified work reference.
    const gap = before.slice(lastEnd)
    const work = /(?:工作|任务)\s*(?:编号|号|ID)?\s*[:：]?\s*$/i.test(gap)
    const qualifier = gap.split(/[，,。；;!?！？\n]/).at(-1)!
    const foreign = /(?:github|gitlab|issues?\b|工单|pull request|\bpr\b)/i
    const suffix = after.split(/[，,。；;!?！？\n#＃]/, 1)[0]
    other = !work && (foreign.test(suffix) || foreign.test(qualifier) ||
      /(?:项目|成员|agent|员工|同事|预设|黑板|邮件|回信|提问|问题|执行编号|版本)(?:的|为|是|编号|号|ID|[:：]|\s)*$/i.test(qualifier) ||
      /^\s*(?:这个|那[个条]|这条|号|指的是|是)?\s*(?:github|gitlab|issues?\b|工单|项目|成员|员工|同事|预设|邮件)/i.test(after) ||
      (other && /^[\s、,，/和及与或–—~-]+$/.test(gap)))
    lastEnd = match.index + match[0].length
    // “#3 是从 issue 里分析的吗” selects work 3. “#39–43 指的是 issue 吗”
    // asks about the same work, not a new permission to read work 39.
    if (!work && (
      other ||
      /^\s*[-–—~～至]\s*[#＃]?[0-9０-９]/.test(after) ||
      /[#＃]\s*[0-9０-９]+\s*[-–—~～至]\s*$/.test(before)
    )) continue
    const id = Number(match[1].normalize('NFKC'))
    if (Number.isSafeInteger(id)) ids.add(id)
  }
  return [...ids]
}

// This only scopes the environment repair tool. It never dispatches a message.
const repairAction = /修好|修复|修一下|改一下|解决|纠正|改正|解阻|补齐|补上|补好|补关联|挂上|挂到|重新关联|关联到|(?:关联|绑定).{0,10}(?:接着|继续)|(?:帮|请|只|仅).{0,12}(?:关联|绑定)/
const repairSubject = /环境|补关联|挂错|独立工作|未挂|缺项目|开发入口|项目.{0,5}(?:遗漏|缺失|挂|绑|选错|补|关联)|(?:补|挂|绑|关联).{0,12}项目/
const repairNotNow = /打算|计划|明天|明日|改天|稍后再|以后再|等我.{0,6}再|什么也?别做|别动|不用动|先不动|暂不操作|不必修|不用修|无需修|不要操作/
const repairReported = /(?:之前|曾经|上次).{0,4}(?:修|关联)|已经修|修好过|修复过|修好了|解决了|失败了|只(?:是|想)?(?:问|咨询|讨论|看看)|举例|例如|据说|他说|转述|引用/
const repairInquiry = /[?“”「」『』"`？]|如果|假如|怎么|什么|能否|是否|为什么|可以吗|如何|进度|进展|怎么样|(?:吗|么|没有|了没)[。！!]*$/
// Require a current, direct request, never a quoted instruction, progress
// lookup or a decision inferred from earlier letters or model output.
export function repairRequest(request: string) {
  const text = request.replace(/《[^》]+》/g, '')
  if (repairNotNow.test(text) || repairReported.test(text) || repairInquiry.test(text)) return false
  if (/(?:不|别|禁止)[^，,。；;]{0,10}(?:修|补|关联|挂|绑定)|(?:项目|仓库)\s*#|换项目/.test(text)) return false
  if (!repairSubject.test(text) || !repairAction.test(text)) return false
  // Require an imperative, either directed at the recipient or following
  // the work reference. A mere mention of an environment is not authority.
  const command = text.replace(/(?:工作|任务)?\s*[#＃]\s*[0-9０-９]+/g, '').trim()
  return /帮|请|麻烦|给我|替我|让原负责人|让负责人|你来|接着做|继续(?:推进|开发)/.test(command) ||
    /^(?:把|给|为|先|只|仅|现在|直接|马上|这项工作|这个工作|任务|工作|的|环境|项目|[，,。：:\s])*(?:修好|修复|修一下|改一下|解决|纠正|改正|解阻|补|关联|绑定|挂上|挂到)/.test(command)
}

export function workReference(question: string, prior: Mail | undefined, find: (id: number) => Mail | undefined) {
  const explicit = numbers(targetText(question))
  let ids = explicit
  for (let m = prior; !ids.length && m && m.fromId === null && m.runId === null; m = m.replyTo === null ? undefined : find(m.replyTo)) {
    if (m.work && (!m.sessionId || m.work.receipts?.length)) {
      // A failed or ambiguous search is a boundary, never silently fall back
      // to an earlier task or give a model all candidate briefs.
      ids = selectedWork(m.work)
      break
    }
    // A repair request in that letter keeps selecting the same work for the
    // follow-ups on its branch, the way a handoff card does.
    ids = m.repairTaskId ? [m.repairTaskId] : m.handoff?.taskId ? [m.handoff.taskId] : numbers(targetText(m.question))
  }
  return { ids }
}

export const releaseLabels: Record<Release['status'], string> = {
  queued: '上线排队中', checking: '上线检查中', switching: '正在切换正式服务', succeeded: '已上线',
  conflict: '合并冲突，未上线', failed: '上线失败', rolled_back: '已回滚',
}

// A deliberately small, read-only projection. Never send cwd, report text,
// board notes, file contents, internal errors or private messages to the model.
export function workFact(db: DatabaseSync, id: number, { goal, owner, phase: currentPhase }: { goal: string; owner: string; phase?: string },
  { latestDeliveryRunId, runningService }: { latestDeliveryRunId: string | null; runningService?: ServiceVersion }) {
  const task = db.prepare(`SELECT p.name AS project,t.acceptedAt,t.canceledAt,t.archivedAt,t.cycle,
    (SELECT status FROM runs WHERE taskId=t.id AND cycle=t.cycle AND parentRunId IS NULL ORDER BY rowid DESC LIMIT 1) AS latest,
    EXISTS(SELECT 1 FROM runs WHERE taskId=t.id AND status='running') AS active,
    EXISTS(SELECT 1 FROM pending_rounds WHERE taskId=t.id) AS pending,
    EXISTS(SELECT 1 FROM pending_questions WHERE taskId=t.id) AS waiting
    FROM tasks t LEFT JOIN projects p ON p.id=t.projectId WHERE t.id=?`).get(id)
  if (!task) return `工作台找不到工作 #${id}。`
  const delivery = db.prepare('SELECT revision,rejectedAt,deliveryCommit FROM deliveries WHERE taskId=? AND id=?').get(id, latestDeliveryRunId)
  const releases = `SELECT a.runId,a.revision,a.status,a.git,a.rollbackId FROM releases a JOIN runs r ON r.id=a.runId WHERE r.taskId=?`
  const last = db.prepare(releases + ' ORDER BY a.rowid DESC LIMIT 1').get(id)
  const success = db.prepare(releases + " AND a.status='succeeded' ORDER BY a.rowid DESC LIMIT 1").get(id)
  const version = (value: unknown) => String(value).slice(0, 12)
  const phase = task.canceledAt ? '已取消' : task.acceptedAt ? '已验收' : task.waiting ? '待答复' : task.active || task.pending || (task.cycle && !task.latest) ? '进行中'
    : task.latest === 'failed' ? '最近执行失败' : task.latest === 'stopped' ? '已停止' : task.latest === 'interrupted' ? '已中断'
    : delivery?.rejectedAt ? '已退回' : delivery ? '已交付' : '暂无交付'
  const project = task.project && /[\\/]/.test(String(task.project)) ? '登记项目' : task.project
  const lines = [`工作 #${id} · ${goal}`, `${project ?? '独立工作'} · 负责人：${owner} · ${currentPhase ?? phase}${task.archivedAt ? ' · 已归档' : ''}`]
  if (task.cycle && !task.latest) lines.push('新周期尚未执行，历史验收不计入本周期。')
  if (delivery?.revision) lines.push('最新交付版本：' + version(delivery.revision))
  if (delivery?.deliveryCommit) lines.push('私有交付提交：' + version(delivery.deliveryCommit))
  if (runningService) lines.push(`当前运行：工作 #${runningService.taskId} 切换的完整服务版本 ${version(runningService.version)}。`)
  else if (last) lines.push('运行版本待核实，版本关系待核实。')
  if (!last) lines.push('本工作没有上线记录。')
  else {
    const outcome = last.rollbackId && last.status === 'succeeded' ? '已回退服务，不修改 Git 分支或推送' : releaseLabels[last.status as Release['status']]
    lines.push(`最近一次发布记录：${version(last.revision)} ${outcome}（交付 ${last.runId}）。`)
    if (success?.git) {
      const git = JSON.parse(String(success.git))
      lines.push(`交付 ${success.runId} · 正式集成 ` + version(git.commit) + ' · ' + (git.pushed ? '已推送' : '尚未确认推送') +
        (git.state === 'failed' ? ' · Git 后续操作失败' : ''))
    }
    if (success && last.status !== 'succeeded') lines.push(`上次成功上线：${version(success.revision)}。`)
    if (delivery?.revision && latestDeliveryRunId !== success?.runId) {
      const published = db.prepare(releases + " AND a.status='succeeded' AND a.runId=?").get(id, latestDeliveryRunId)
      lines.push(published ? '最新交付有成功上线记录。' : '最新交付还没有成功上线记录。')
    }
  }
  return lines.join('\n')
}

export const workActions = {
  start: '启动负责人', resume: '按答复继续', stop: '停止执行', transfer: '转交负责人',
  delegate: '分工委派', answer: '答复问题', supplement: '要求补充', review: '独立复核',
  reject: '退回版本', accept: '验收成果', archive: '归档', restore: '恢复工作',
}
export type WorkAction = keyof typeof workActions
export type Receipt = { taskId: number; message: string; runs?: string[]; signature: string }
export type WorkLookup = { ids: number[]; questionId?: number; candidates?: boolean; action?: WorkAction; receipts?: Receipt[]; truncated?: boolean }
function selectedWork(work: WorkLookup) {
  if (work.receipts?.length) return work.receipts.map(r => r.taskId)
  return work.candidates ? [] : work.ids
}

// Only inspect the address for work references; never treat the body of a
// proposed answer or delegation as additional work selected by the user.
function targetText(question: string) {
  return question.replace(/((?:工作|任务)(?:编号|号|ID)?)[：:]\s*(?=[#＃0-9０-９])/gi, '$1 ').split(/[：:\n]/, 1)[0]
}
