import type { DatabaseSync } from 'node:sqlite'
import type { Mail } from './mail.ts'
import { isMailContext } from './mail-context.ts'
import { workReference } from './mail-work.ts'

export type OwnerFocus = { taskId: number; cycle: number; transferId: number | null }
type Binding = { taskId: number; transferId: number; cycle: number }
type Scope =
  | { kind: 'none' }
  | { kind: 'choices'; titles: string[] }
  | { kind: 'selected'; goal: string; via: string; focus?: OwnerFocus } & Binding
  | { kind: 'stale' }

type Responsibility = Binding & {
  goal: string; parentTaskId: number | null; active: number; transferredAt: string
}
type Candidate = Responsibility & { focus?: OwnerFocus }

// Keep former responsibilities for matching an old title, never for suggestions.
function responsibilities(db: DatabaseSync, agentId: number) {
  return db.prepare(`WITH mine AS (
      SELECT DISTINCT taskId FROM team_changes WHERE kind='transfer' AND agentId=?
    ) SELECT t.id taskId,t.parentTaskId,t.cycle,c.id transferId,c.createdAt transferredAt,
      c.agentId IS ? AND t.archivedAt IS NULL AND t.canceledAt IS NULL AS active,
      coalesce((SELECT replacement FROM requirement_changes WHERE item=t.id||':0'
        ORDER BY decision DESC LIMIT 1),t.goal) goal
    FROM mine JOIN tasks t ON t.id=mine.taskId JOIN team_changes c ON c.id=(
      SELECT id FROM team_changes WHERE taskId=t.id AND kind='transfer' ORDER BY id DESC LIMIT 1
    ) ORDER BY t.id`).all(agentId, agentId) as Responsibility[]
}

function children(db: DatabaseSync, byId: Map<number, Responsibility>): Candidate[] {
  const parents = [...byId.values()].filter(t => t.active && t.parentTaskId === null)
  const rows = db.prepare(`SELECT t.id,t.parentTaskId,t.cycle,c.id transferId,coalesce(c.createdAt,t.createdAt) transferredAt,
      coalesce((SELECT replacement FROM requirement_changes WHERE item=t.id||':0'
        ORDER BY decision DESC LIMIT 1),t.goal) goal
    FROM tasks t JOIN tasks p ON p.id=t.parentTaskId AND p.projectId IS t.projectId
    LEFT JOIN team_changes c ON c.id=(SELECT max(id) FROM team_changes WHERE taskId=t.id AND kind='transfer')
    WHERE t.parentTaskId IN (SELECT value FROM json_each(?)) AND t.archivedAt IS NULL AND t.canceledAt IS NULL
    ORDER BY t.id`).all(JSON.stringify(parents.map(t => t.taskId)))
  return rows.map(row => {
    const parent = byId.get(Number(row.parentTaskId))!
    const transferredAt = String(row.transferredAt)
    return { ...parent, goal: String(row.goal), transferredAt: transferredAt > parent.transferredAt ? transferredAt : parent.transferredAt,
      focus: { taskId: Number(row.id), cycle: Number(row.cycle), transferId: row.transferId === null ? null : Number(row.transferId) } }
  })
}

function previousAnswers(db: DatabaseSync, branch: Mail[]) {
  const answers = new Map<number, Binding & { focusJson?: string | null }>()
  if (!branch.length) return answers
  const columns = db.prepare("SELECT name FROM pragma_table_info('owner_answers')").all()
  if (!columns.length) return answers
  const focus = columns.some(c => c.name === 'focusJson') ? ',focusJson' : ''
  const rows = db.prepare(`SELECT mailId,taskId,transferId,cycle${focus} FROM owner_answers
    WHERE mailId IN (SELECT value FROM json_each(?))`).all(JSON.stringify(branch.map(m => m.id)))
  for (const row of rows) answers.set(Number(row.mailId), row as Binding)
  return answers
}

const inquiries = [
  /进展|进度|工作量|现状|做到哪|进行到|推进到|(?:工作|任务|项目|整体|团队).{0,6}(?:怎么样|如何|情况|状态|到哪了)/,
  /(?:做|干|忙|完成|交付|推进|处理|产出|交回|提交|安排|执行|贡献)(?:了|过|了些|了点|过了)?(?:什么|啥|哪些|多少|几)(?=$|[？?，,。！!\s]|工作|事|成果|贡献|次|项|个|份|天|了|呢)/,
  /(?:什么|哪些|多少|几次).{0,10}(?:完成|成果|交回|产出|交付|贡献|执行|失败|异常|阻塞|变化|待办|剩下)|(?:完成|做完|交付|验收)了?吗/,
  /(?:怎么|为什么|为啥).{0,8}(?:没动|不动|没做|停|卡|这么慢|没(?:有)?(?:继续)?推进)|卡在|卡哪|卡住|阻塞|阻碍/,
  /(?:下一步|接下来).{0,6}(?:安排|准备|计划|打算|怎么|做什么|谁来)|下一步[？?]?$/,
]
const progress = (text: string) => inquiries.some(pattern => pattern.test(text))
export const wantsEvidence = /逐条|逐笔|逐项查证|证据页|原始凭据|列出.{0,8}(?:依据|出处|引用|明细)|有哪些依据/
export function recallsAnswer(question: string) {
  const text = questionText(question)
  if (!/(?:上一次|上次|上一封|之前的|当时的).{0,5}(?:回信|答复|回答|回复|你说)/.test(text)) return false
  return /当时|原文|回看|不要报最新|原样/.test(text) ||
    !/(?:之后|以来|回信后|答复后|回答后|回复后|变化|现在|目前|当前|最近|最新)/.test(text)
}
const continuation = /详细点|具体点|说详细|详细说|展开说|再说说|细说|我问的是你(?:自己|本人|个人)|(?:你自己|你本人|你个人|团队|然后|依据|证据|那现在)呢|哪几[个项次]|有变化吗|查一下啊/
const operation = /^(?:启动|开工|执行|归档|取消|转交|委派|分派|派发|重试|重开|验收|上线|发布|修改|修复|创建|新建|交办|停止|暂停|推进|恢复|重启|更新|写|做一下)(?!了|到哪|过)/
function command(text: string) {
  if (/\btask_\w+|^\//i.test(text)) return true
  const address = text.replace(/(?:工作|子?任务|子项)?\s*[#＃]\s*[0-9０-９]+/g, '')
  return address.split(/[，,。；;]|然后|顺便|并且/).some(part => operation.test(part.replace(
    /^(?:请|帮我|麻烦|你|先|马上|现在|直接|把|将|给我|去|再|继续|立即|\s)+/, '')))
}
const unrelated = /进度条|翻译|用英语|怎么(?:写|读|说)|是什么意思|举例|造句|天气|(?:切换|换|另起|另开)(?:一?个)?新?话题|另一个话题|(?:聊|说|谈)(?:点|一?点|些)?别的|不(?:聊|谈|说)(?:这(?:个|件|项)?|工作)/
const followTitle = /^(?:换成|换到|我问的是|我是说)|(?:怎么样|如何|呢|情况|状态|怎样了|到哪了)[？?。]*$/

function direct(m: Mail) {
  return m.fromId === null && m.taskId === null && m.runId === null && !m.anchor && m.context?.runId === undefined
}

function questionText(question: string) {
  return question.trim().replace(/^>.*$/gm, '').replace(/```[\s\S]*?```|`[^`]*`|[“「『"][^”」』"]*[#＃][^”」』"]*[”」』"]/g, '').trim()
}

function named(text: string, tasks: Candidate[]) {
  const matches = tasks.filter(t => text.includes(t.goal))
  if (matches.length) return matches.filter(t => !matches.some(other => other.goal !== t.goal && other.goal.includes(t.goal)))
  const topic = text.split(/进度|进展|怎么样|如何|情况|状态|呢|[，,？?]/, 1)[0]
    .replace(/^(?:我问的是|我是说|换成|换到|那|关于|看看|查一下|请问|工作|任务|\s)+/, '')
    .replace(/(?:的|整体|现在|最近|这项工作|这个任务|\s)+$/, '')
  if (topic.length < 2 || /[你我]|工作|任务|今天|几天|具体|详细|下一步/.test(topic)) return []
  return tasks.filter(t => t.goal.includes(topic))
}

function resolve(tasks: Candidate[], via: string, prior?: Mail): Scope {
  const active = tasks.filter(t => t.active)
  if (!active.length) return { kind: 'stale' }
  if (active.length > 1) {
    const titles = active.slice(0, 5).map(t => Array.from(t.goal.replace(/\s+/g, ' ')).slice(0, 32).join(''))
    return { kind: 'choices', titles }
  }
  const { taskId, transferId, cycle, goal, transferredAt, focus } = active[0]
  if (prior && Date.parse(transferredAt) > Date.parse(prior.createdAt)) return { kind: 'stale' }
  return { kind: 'selected', taskId, transferId, cycle, goal, via, ...(focus && { focus }) }
}

export function ownerScope(db: DatabaseSync, mail: Mail, branch: Mail[]): Scope {
  const none = { kind: 'none' } as const
  const stale = { kind: 'stale' } as const
  const text = questionText(mail.question)
  // Reading a delivery must not supersede an explicitly named child or widen a quoted selection.
  let attached: Responsibility | undefined
  if (!direct(mail)) {
    if (mail.taskId !== null || mail.runId !== null || mail.fromId !== null || mail.anchor || !mail.context?.runId ||
        mail.context.selection || !/整体|整个工作|整个任务|这项工作|这个任务|子任务|子项/.test(text) || !progress(text) || command(text) || unrelated.test(text)) return none
    const source = responsibilities(db, mail.agentId).find(t => t.taskId === mail.context?.taskId && t.active)
    if (!source || !isMailContext(db, mail.context)) return none
    if (!/子任务|子项/.test(text)) return resolve([source], 'context')
    attached = source
  }
  if (!text || command(text) || unrelated.test(text)) return none
  const inquiry = progress(text)
  const follow = continuation.test(text) || wantsEvidence.test(text) || recallsAnswer(text)
  const clarification = branch.length > 0 && progress(branch[0].question)
  if (!inquiry && !follow && !followTitle.test(text) && !clarification) return none

  const tasks = responsibilities(db, mail.agentId)
  if (!tasks.length) return none
  const byId = new Map(tasks.map(t => [t.taskId, t]))
  if (!attached && mail.context?.taskId && /子任务|子项/.test(text)) {
    const source = byId.get(mail.context.taskId)
    if (source && source.parentTaskId === null) {
      if (!source.active || !isMailContext(db, mail.context)) return stale
      attached = source
    }
  }
  let childTasks: Candidate[] | undefined
  const focused = () => childTasks ??= children(db, attached ? new Map([[attached.taskId, attached]]) : byId)
  function selection(m: Mail, question: string): Scope | undefined {
    const prior = m === mail ? undefined : m
    const { ids } = workReference(question, undefined, () => undefined)
    const child = /子任务|子项/.test(question)
    if (ids.length) {
      const selected = ids.map(id => {
        const own = byId.get(id)
        if (!child) return own
        return focused().find(t => t.focus?.taskId === id) ?? (!attached && own?.parentTaskId ? own : undefined)
      }).filter((t): t is Candidate => !!t?.active)
      if (selected.length !== ids.length) return stale
      return resolve(selected, prior ? 'branch' : 'number', prior)
    }
    if (/[#＃]\s*[0-9０-９]/.test(question)) return none
    if (child) {
      const title = question.match(/(?:子任务|子项)\s*[『「“《"]([^』」”》"]+)[』」”》"]/)?.[1].trim()
      const candidates = focused()
      const ids = new Set(candidates.map(t => t.focus?.taskId))
      const all = attached ? candidates : [...candidates, ...tasks.filter(t => t.parentTaskId !== null && !ids.has(t.taskId))]
      const matches = title ? all.filter(t => t.goal === title) : named(question, all)
      if (title || matches.length) return resolve(matches, prior ? 'branch' : 'title', prior)
      if (attached || /(?:只|仅)(?:问|看)子(?:任务|项)/.test(question)) return stale
    }
    const titles = named(question, tasks)
    if (titles.length) return resolve(titles, prior ? 'branch' : 'title', prior)
    if (!prior && !inquiry && !follow) return none
    if (m.context?.taskId !== undefined) {
      if (!isMailContext(db, m.context)) return stale
      const task = byId.get(m.context.taskId)
      return task ? resolve([task], prior ? 'branch' : 'context', prior) : stale
    }
  }

  const current = selection(mail, text)
  if (current) return current
  const answers = previousAnswers(db, branch)
  for (const [index, prior] of branch.entries()) {
    if (prior.agentId !== mail.agentId) return none
    const question = questionText(prior.question)
    if (unrelated.test(question)) return none
    const answer = answers.get(prior.id)
    if (!direct(prior) && !answer) return none
    if (answer) {
      const task = byId.get(answer.taskId)
      if (!task || task.transferId !== answer.transferId || task.cycle !== answer.cycle) return stale
      if (answer.focusJson != null) {
        let saved: OwnerFocus
        try { saved = JSON.parse(answer.focusJson) } catch { return stale }
        const match = focused().find(t => t.taskId === task.taskId && t.focus && t.focus.taskId === saved?.taskId &&
          t.focus.cycle === saved.cycle && t.focus.transferId === saved.transferId)
        return match ? resolve([match], 'answer') : stale
      }
      return resolve([task], 'answer')
    }
    if (command(question)) continue
    if (!prior.context && !progress(question) && !followTitle.test(question) && !/[#＃]/.test(question) &&
        !progress(branch[index + 1]?.question ?? '')) continue
    const selected = selection(prior, question)
    if (selected) return selected
  }
  if (!inquiry && !clarification) return none
  const roots = tasks.filter(t => t.active && (t.parentTaskId === null || !byId.get(t.parentTaskId)?.active))
  return roots.length ? resolve(roots, 'owner') : none
}
