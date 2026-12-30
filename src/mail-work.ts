import type { DatabaseSync } from 'node:sqlite'
import type { Mail } from './mail.ts'
import type { Release } from './model.ts'

// Only user questions on this reply chain can select work. A model's answer
// (or a neighbouring conversation) must never expand the next lookup.
const reference = /(?<![\w/#＃])[#＃]\s*([0-9０-９]+)(?![\w])/g
function numbers(question: string) {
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
    other = !work && (/(?:github|gitlab|issues?\b|工单|pull request|\bpr\b)/i.test(qualifier) ||
      /(?:项目|成员|agent|员工|同事|预设|黑板|邮件|回信)(?:的|为|是|编号|号|ID|[:：]|\s)*$/i.test(qualifier) ||
      /^\s*(?:这个|那[个条]|这条|号|指的是|是)?\s*(?:github\s*)?(?:issues?\b|工单|项目|成员|员工|同事|预设|邮件)/i.test(after) ||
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

export function workReference(question: string, prior: Mail | undefined, find: (id: number) => Mail | undefined) {
  const explicit = numbers(question)
  let ids = explicit
  for (let m = prior; !ids.length && m && m.fromId === null && m.runId === null; m = m.replyTo === null ? undefined : find(m.replyTo)) {
    ids = m.handoff?.taskId ? [m.handoff.taskId] : numbers(m.question)
  }
  // Recognise simple status checks only. Open-ended questions still go to
  // the recipient with live facts; none of these patterns authorise writes.
  const text = question.replace(reference, '').replace(/[\s，,。？?！!、]/g, '')
    .replace(/^(?:请问|帮我查一下|查一下|看看|你知道)?(?:工作|任务)?(?:现在|目前|最新)?/, '')
  const lookup = ids.length > 0 && (
    (!text && (!!explicit.length || /现在|目前|最新/.test(question))) ||
    /^是(?:哪个|什么|哪一项)(?:工作|任务|情况)?(?:吗|呢)?$/.test(text) ||
    /^(?:上线|发布|部署|工作|任务)?(?:进度|进展|状态|情况)(?:如何|怎么样|呢)?$/.test(text) ||
    /^(?:已经|是否已?|有没有)?(?:上线|发布|部署)(?:了|成功|完成)?(?:了吗|没有|没|吗|了没)?$/.test(text) ||
    /^(?:怎么样了?|呢)$/.test(text)
  )
  return { ids, lookup }
}

export const releaseLabels: Record<Release['status'], string> = {
  queued: '上线排队中', checking: '上线检查中', switching: '正在切换正式服务', succeeded: '已上线',
  conflict: '合并冲突，未上线', failed: '上线失败', rolled_back: '已回滚',
}

// A deliberately small, read-only projection. Never send cwd, report text,
// board notes, file contents, internal errors or private messages to the model.
export function workFact(db: DatabaseSync, id: number) {
  const task = db.prepare(`SELECT t.goal,p.name AS project,t.acceptedAt,t.archivedAt,
    (SELECT a.name FROM team_changes c LEFT JOIN agents a ON a.id=c.agentId
      WHERE c.taskId=t.id AND c.kind='transfer' ORDER BY c.id DESC LIMIT 1) AS owner,
    (SELECT status FROM runs WHERE taskId=t.id AND parentRunId IS NULL ORDER BY rowid DESC LIMIT 1) AS latest,
    EXISTS(SELECT 1 FROM pending_rounds WHERE taskId=t.id) AS pending,
    EXISTS(SELECT 1 FROM board WHERE taskId=t.id AND kind='question' AND answer IS NULL) AS waiting
    FROM tasks t LEFT JOIN projects p ON p.id=t.projectId WHERE t.id=?`).get(id)
  if (!task) return `工作台找不到工作 #${id}。`
  const delivery = db.prepare(`SELECT revision,rejectedAt FROM deliveries WHERE taskId=? ORDER BY startedAt DESC LIMIT 1`).get(id)
  const releases = `SELECT a.revision,a.status FROM releases a JOIN runs r ON r.id=a.runId WHERE r.taskId=?`
  const last = db.prepare(releases + ' ORDER BY a.rowid DESC LIMIT 1').get(id)
  const success = db.prepare(releases + " AND a.status='succeeded' ORDER BY a.rowid DESC LIMIT 1").get(id)
  const version = (value: unknown) => String(value).slice(0, 12)
  const phase = task.acceptedAt ? '已验收' : task.waiting ? '待答复' : task.latest === 'running' || task.pending ? '进行中'
    : task.latest === 'failed' ? '最近执行失败' : task.latest === 'stopped' ? '已停止' : task.latest === 'interrupted' ? '已中断'
    : delivery?.rejectedAt ? '已退回' : delivery ? '已交付' : '暂无交付'
  const project = task.project && /[\\/]/.test(String(task.project)) ? '登记项目' : task.project
  const lines = [`工作 #${id} · ${task.goal}`, `${project ?? '独立工作'} · 负责人：${task.owner ?? '我'} · ${phase}${task.archivedAt ? ' · 已归档' : ''}`]
  if (delivery?.revision) lines.push('最新交付版本：' + version(delivery.revision))
  if (!last) lines.push('工作台没有上线记录。')
  else {
    lines.push(`最近一次发布：${version(last.revision)} ${releaseLabels[last.status as Release['status']]}。`)
    if (success && last.status !== 'succeeded') lines.push(`上次成功上线：${version(success.revision)}。`)
    if (delivery?.revision && delivery.revision !== last.revision && delivery.revision !== success?.revision) {
      const published = db.prepare(releases + " AND a.status='succeeded' AND a.revision=?").get(id, delivery.revision)
      lines.push(published ? '最新交付有成功上线记录。' : '最新交付还没有成功上线记录。')
    }
  }
  return lines.join('\n')
}
