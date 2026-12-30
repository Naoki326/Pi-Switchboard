import type { DatabaseSync } from 'node:sqlite'
import type { Mail } from './mail.ts'
import type { Release } from './model.ts'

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

export function workReference(question: string, prior: Mail | undefined, find: (id: number) => Mail | undefined) {
  const explicit = numbers(targetText(question))
  let ids = explicit
  for (let m = prior; !ids.length && m && m.fromId === null && m.runId === null; m = m.replyTo === null ? undefined : find(m.replyTo)) {
    if (m.work) {
      // A failed or ambiguous search is a boundary, never silently fall back
      // to an earlier task or give a model all candidate briefs.
      ids = selectedWork(m.work)
      break
    }
    ids = m.handoff?.taskId ? [m.handoff.taskId] : numbers(targetText(m.question))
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
    EXISTS(SELECT 1 FROM runs WHERE taskId=t.id AND status='running') AS active,
    EXISTS(SELECT 1 FROM pending_rounds WHERE taskId=t.id) AS pending,
    EXISTS(SELECT 1 FROM board WHERE taskId=t.id AND kind='question' AND answer IS NULL) AS waiting
    FROM tasks t LEFT JOIN projects p ON p.id=t.projectId WHERE t.id=?`).get(id)
  if (!task) return `工作台找不到工作 #${id}。`
  const delivery = db.prepare(`SELECT revision,rejectedAt FROM deliveries WHERE taskId=? ORDER BY startedAt DESC LIMIT 1`).get(id)
  const releases = `SELECT a.revision,a.status FROM releases a JOIN runs r ON r.id=a.runId WHERE r.taskId=?`
  const last = db.prepare(releases + ' ORDER BY a.rowid DESC LIMIT 1').get(id)
  const success = db.prepare(releases + " AND a.status='succeeded' ORDER BY a.rowid DESC LIMIT 1").get(id)
  const version = (value: unknown) => String(value).slice(0, 12)
  const phase = task.acceptedAt ? '已验收' : task.waiting ? '待答复' : task.active || task.pending ? '进行中'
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

// Suggestions only. Neither a verb nor a match is a write permission.
const verbs: [RegExp, WorkAction][] = [
  [/恢复|取消归档|移出归档/, 'restore'], [/归档/, 'archive'], [/停止|停掉|停下|中止|终止|暂停/, 'stop'],
  [/转交|移交|换负责人|接回|接手负责|改由|交给.+负责/, 'transfer'], [/退回|打回/, 'reject'],
  [/按答复继续/, 'resume'], [/答复|回答|回复/, 'answer'], [/验收/, 'accept'], [/补充|返工|修改成果/, 'supplement'],
  [/复核|复审/, 'review'], [/分工|委派|派给|分给/, 'delegate'], [/继续|接着做/, 'resume'], [/启动|推进|开工|开始执行/, 'start'],
]
const statusWords = /进度|进展|状态|情况|怎么样|到哪|如何了|谁(?:在)?负责|负责人是谁|待决|待答复|有什么问题|在等|交付|成果|发布|上线|部署|做完|完成了|做好了|处理完|卡在哪|还要我|需要我|查工作|找工作|查找|搜索|找一下|哪些工作|工作列表/
const compact = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '')
// A proposed answer, delegation or opinion may itself contain quotes, names
// and numbers. Only the addressing part can select work.
function targetText(question: string) {
  const header = question.split(/[：:\n]/, 1)[0]
  // Keep “工作编号：#5”; in “答复问题 #2：…” everything after the colon is content.
  if (!verbs.some(([re]) => re.test(header))) return question
  if (/(?:工作|任务)(?:编号)?$/.test(header) && /[：:]\s*[#＃]/.test(question)) {
    return question.replace(/((?:工作|任务)(?:编号)?)[：:]\s*(?=[#＃])/, '$1 ').split(/[：:\n]/, 1)[0]
  }
  return header
}
const browseAll = /^(?:请|帮我|我想|看看|我|最近)*(?:查|找|搜|查看|查找|搜索|列出|有哪些|所有|全部)?(?:工作|任务)(?:列表)?[?。!]*$/
const searchPrefix = /^(?:请|帮我)?(?:查找|查询|查|搜|找|搜索)(?:工作|任务)(?:名|名称)?:/
const normalizeName = (s: string) => s.replace(/^(?:麻烦|请问|请|帮我|给我|把|将|我想看|我想|帮忙|看一下|看看|查看|查一下|找一下|查找|搜索|查询|搜一下|查下|找下|找|查|搜|工作名称|工作名|工作|任务|叫做|叫|关于|启动|继续|推进|停止|转交|验收|归档|恢复|退回|复核|答复|分工|之前|这项|这个|那项|那个)+/, '')
  .split(/(?:这项|那项|这个|那个)?(?:任务|工作)|的?(?:现在|目前|当前|最近|最新|进度|状态|情况|怎么样|如何|进展|待决|交付|成果|上线|发布|做完|谁负责|转交|交给|分给|派给|改由|继续|启动|停止|答复|验收|退回|归档|恢复|复核|补充|分工|有没有|需要我|还有什么)/)[0]
  .replace(/(?:的|呢|吧)$/, '')

export function localWork(question: string, prior: Mail | undefined, find: (id: number) => Mail | undefined,
  catalog: () => { id: number; goal: string }[]): WorkLookup | undefined {
  const header = targetText(question)
  const q = compact(header)
  if (!q) return
  const explicit = numbers(header)
  const external = /github|gitlab|\bissues?\b|工单|pull request|\bpr\b/i.test(header)
  if (external && !explicit.length) return
  const directSearch = searchPrefix.test(q)
  if (!directSearch && /另建|新建|新开|创建|新工作|建档|交办新|为什么|为何|分析一下|下一步建议|怎么办|怎么做|原始要求|原始交办|交办背景|编号来源|怎么回事/.test(q)) return
  const ref = workReference(header, prior, find)
  const intent = q.replace(/[「“《"『][^」”》"』]+[」”》"』]/g, '')
  const verb = verbs.find(([pattern]) => pattern.test(intent))?.[1]
  const action = directSearch || /不要|别再|先别|暂不|不想|能否|是否|有没有/.test(intent)
    ? undefined : verb
  const questionId = Number(q.match(/(?:问题|提问|黑板)(?:编号)?#(\d+)/)?.[1]) || undefined
  const status = statusWords.test(q) || ref.lookup || /在做什么|进行得|做得怎样|还在跑|到哪一步|待确认|有结果|有回复|完成没|有更新/.test(q) ||
    (ref.ids.length && /结果|报告|做到|完成|在做|还在|搞定|待处理|决定|版本|进到|卡住|要我选|谁在做|在跑|有哪些问题|还差什么/.test(q))
  const search = directSearch || /(?:查|找|搜|列出|看看).*(?:工作|任务)|(?:工作|任务)(?:名|叫)|^(?:找|查|搜)(?:一下|下|看|找|索)?/.test(q)
  const quoted = [...q.matchAll(/[「“《"『]([^」”》"』]+)[」”》"』]/g)].map(m => m[1])
  const subject = q.replace(searchPrefix, '')
  if (explicit.length && /^(?:工作|任务)(?:编号|号|id):?\d+$/.test(q)) return { ids: explicit }
  if (explicit.length < 2 && !status && !verb && !search && !quoted.length && !/呢[?。!]*$/.test(q)) return
  if (explicit.length && !quoted.length && !/和|与|及|、/.test(subject)) return { ids: explicit, action, questionId }
  const ids = new Set(explicit)
  const browse = browseAll.test(q)
  let candidates = browse
  const titles = catalog().map(t => ({ id: t.id, name: compact(t.goal) }))
  const keys = quoted.length ? quoted : directSearch ? [subject] :
    subject.replace(/(?:工作|任务|问题|提问|黑板)?#\d+/g, ' ').split(/以及|和|与|及|[?.!,。，！、\s]+/).map(normalizeName).filter(k => k.length >= 2)
  const inherited = ref.ids.length ? ref.ids : prior?.work?.candidates ? prior.work.ids : []
  const hasSubject = keys.length > 0 && !questionId &&
    !/^(?:这|那|它|刚才|刚刚|上面|上次|原来|现在|目前|最新|还有|有哪些|看看|给|问题|成果|版本|一下|负责人|执行|交付|本次|第\d+次|按|当前|待|已经|有没|有什么|只|仅|再|先|是否|需要|帮|要求|请|告诉我)/.test(keys[0])
  const named = directSearch || !!quoted.length || (hasSubject &&
    (search || /这项工作|那项工作|进度|状态|进展|.+(?:转交|归档)/.test(q) || /^(?:请|帮我)?(?:归档|恢复|启动|退回|验收)/.test(q)))
  if (browse) for (const t of titles) ids.add(t.id)
  // Do not interpret the words of an action on a selected task as a new
  // title. Explicit names, quoted references and mixed lists can switch it.
  const byName = !questionId && (!explicit.length || quoted.length || /和|与|及|、/.test(subject)) &&
    (!inherited.length || named || !action || explicit.length || /这项工作|那项工作/.test(q))
  if (byName) {
    for (const key of keys) {
      const found = titles.filter(t => key && t.name.includes(key))
      if (found.length > 1) candidates = true
      for (const t of found) ids.add(t.id)
    }
    if (!quoted.length && !directSearch) for (const t of titles) if (t.name.length >= 2 && subject.includes(t.name)) ids.add(t.id)
  }
  if (ids.size > 1 && !explicit.length && keys.length < 2) candidates = true
  if (!ids.size && !browse) {
    if (inherited.length && !named) return { ids: inherited, action, questionId, candidates: !ref.ids.length }
    if (!inherited.length && !action && !/工作|任务|进度|进展|状态|待决问题|待答复/.test(q)) return
    if (!search && !/工作|任务/.test(q) && !named && !/进度|进展|状态|待决问题|待答复/.test(q)) return
    if (!named) {
      candidates = true
      for (const t of titles) ids.add(t.id)
    }
  }
  return { ids: [...ids].slice(0, 30), action, questionId, candidates, truncated: ids.size > 30 }
}
