import type { DatabaseSync } from 'node:sqlite'
import { projectRoot } from './project.ts'

// Registration canonicalises paths. Match the instance exactly, like releases;
// never turn process.cwd() itself into a file grant or send it to a model.
export function workbenchProject(db: DatabaseSync) {
  const rows = db.prepare(`SELECT p.id,p.name FROM projects p JOIN project_resources r ON r.projectId=p.id
    WHERE r.removed=0 AND r.path=?`).all(projectRoot(process.cwd()))
  const row = rows.length === 1 ? rows[0] : undefined
  return row && { id: Number(row.id), name: projectLabel(row.name) }
}
export function projectLabel(name: unknown) {
  return /[\\/]/.test(String(name)) ? '登记项目' : String(name)
}

const subject = /工作台|(?:pi[- ]?)?switchboard/i
const alias = /^(?:工作台|(?:pi[- ]?)?switchboard)$/i
const feature = /交办卡|黑板|私聊|自主分工|待答复|(?:验收|交付).{0,12}(?:工作|版本|继续|推进|流程)|工作.{0,12}(?:验收|交付|推进)/
const change = /开发|实现|改进|改造|改动|改版|增强|优化|修复|修正|调整|增加|新增|支持|改成|改为|改一?下|改(?=工作台)|改好|做出|落地|修改|完善|重构|迭代|改功能|加(?:上|个|一个)|要能|允许|可以.{0,6}(?:重新|继续)/
const independent = /(?:选|保持|作为|按|就)独立|^独立$|独立(?:工作|任务|建档|处理|推进|做)|项目(?:先|暂时|暂且|就|保持)?(?:空着|留空|为空|选无|选空)/
const omitProject = /(?:不|别|无需|禁止|取消)(?:要|用|必|需|再|给我|进行|去|做)?(?:关联|绑定|挂靠|挂载|挂.{0,4}(?:项目|仓库)|选.{0,4}项目|填项目|用项目)|项目[^，,。；;\n]{0,6}(?:不|别|无需|禁止)(?:要|用|必|需|再|去)?(?:挂|选|填|关联|绑定)/
const unrelated = /(?:不是|并非|不改|别改|不要改|无关|别动|不要动).{0,8}(?:工作台|switchboard)|(?:别的|其他|另一个|外部|其它)(?:项目|系统|仓库|工作台)|(?:订单|客服|运营|商家|管理|业务|第三方|外部|企业|钉钉|飞书|微信|后台里|系统里|后台|系统)的?工作台|(?:工作台|switchboard).{0,8}(?:还是|或者|无关)|(?:还是|或者).{0,8}工作台/i
const advisory = /(?:只|仅|先).{0,5}(?:建议|思路|方案|文档|报告|意见|可行性)|(?:不|别|禁止|不要)(?:用|必|再|实际|直接)?(?:写程序|编程|写代码|改动|动手|改源码|动源码|做开发|实施|落地|开工)|(?:不|别|无需|禁止|先不|暂不|不要)(?:再|直接|去|真的|实际|进行)?(?:修改|改代码|改功能|改工作台|动代码|写代码|开发|实现|执行开发|修复|做功能)|(?:只|仅|先).{0,4}(?:聊|咨询|讨论|调研|分析|评估|设计|解释|研究|比较|看|复核|调查|出方案|写文档|提建议)|只读|(?:咨询|调研|评估|分析|讨论|研究|解释|调查|复核).{0,12}(?:工作台|方案)|(?:咨询|调研|评估|分析|讨论|研究|解释|调查|复核|报告|建议书|方案设计)[。！!]?$/m
const inquiry = /(?:如何|怎么|能否|是否可以).{0,10}(?:开发|改进|实现|修改|优化)/
const management = /(?:创建|添加|增加|新增|新建|删除|移除|修改|调整|配置|更新|启用|停用|给).{0,10}(?:成员|员工|预设|模型|个人指令|配置|开关|权限|MCP 服务|助手|同事|Agent)(?!管理(?:页|功能))|(?:成员|预设|模型|配置|工具).{0,6}(?:改名|改成|改为|设为|切换)/i
const assent = /^(?:(?:好[的啊]?|可以|行|同意|对|没问题|嗯)[，, ]*)?(?:好[的啊]?|可以|对|行|嗯|同意|认可|确定|没问题|就这[么样](?:办|做|改|推进)?吧?|就按.{0,8}|按.{0,8}(?:做|办|改|实施)吧?|开工|开始(?:做|改|干|开发|实施)?吧?|去做吧?|做吧|继续|推进|交办|那就.{0,12}|交给.{1,10}|安排.{0,8})[\s，,。！!]*$/
const record = /(?:只|仅|先).{0,4}(?:建(?:个|一个)?档|记录|登记)|(?:只|仅).{0,3}创建/
const execution = /恢复|接续|继续|推进|执行|重启|启动|唤醒|重跑|接着|开工|再做|开始|开发|运行|调用|模型|动手|实施|分工|转交|安排|花费|费用|跑起来/

// The same hold applies to cards, direct MCP scheduling and old blockers.
// Do not let a positive clause override a later stop or a prerequisite.
export function deferExecution(text: string) {
  if (/等(?:待)?(?:我|通知|确认|批准|答复)|暂停|暂缓|先停|稍后再|之后再|以后再|明天|下周|改天|另行通知/.test(text)) return true
  return text.split(/[，,。；;！？\n]/).some(clause => {
    const hold = clause.match(/不要|不必|不再|不用|别|禁止|无需|停止|取消|暂不|先不|不(?=恢复|接续|继续|推进|执行|启动|开工|调用|运行|开发|开始)/)
    return hold && execution.test(clause.slice(hold.index! + hold[0].length))
  })
}

// Negative scope survives a summary which omits the constraint. It can only
// veto inference; it never grants a project or starts an execution.
export function independentChoice(text: string) {
  return independent.test(text) || omitProject.test(text)
}

function namedElsewhere(text: string) {
  // Apply the same check to a branch and to the stored goal. Do not infer
  // the instance merely because another application's feature is 工作台.
  const rest = text.replace(/(?:工作台|switchboard)的?(?:项目|仓库)|项目\s*#\d+/gi, '')
  return /(?:给|为|在|到|改)[^。；，,\s]{1,10}(?:项目|仓库)(?:的|里|中|做|开发|改|加|实现|优化|调整|修)|(?:项目|仓库)(?:里的|中的|的)工作台/.test(rest)
}

export function otherProject(db: DatabaseSync, text: string, projectId: number) {
  return unrelated.test(text) || namedElsewhere(text) || db.prepare('SELECT name FROM projects WHERE id<>? AND length(name)>1 AND instr(?,name)>0')
    .all(projectId, text).some(p => !alias.test(String(p.name))) ||
    [...text.normalize('NFKC').matchAll(/项目\s*(?:编号|ID|号)?\s*:?\s*#\s*(\d+)/gi)].some(m => Number(m[1]) !== projectId)
}

export function developmentGoal(goal: string, context = '') {
  const text = goal + '\n' + context
  const targeted = subject.test(goal) || (feature.test(goal) && subject.test(context))
  return targeted && change.test(goal) && !/(?:可以吗|支持吗|能否|吗[？?]?$|[？?]$)/.test(goal) &&
    !independentChoice(text) && !unrelated.test(text) &&
    !advisory.test(text) && !inquiry.test(goal) && !management.test(goal)
}

// Questions are newest first and come exclusively from this user's reply chain.
// A model's summary can disambiguate a feature but cannot supply user intent.
export function projectSelection(db: DatabaseSync, questions: string[], workIds: number[], previousReply?: string | null) {
  const work = db.prepare('SELECT projectId FROM tasks WHERE id=?')
  const referenced = new Set(workIds.map(id => work.get(id)?.projectId).filter(Boolean))
  const latest = questions[0].trim()
  const history = questions.join('\n')
  for (const match of history.normalize('NFKC').matchAll(/项目\s*(?:编号|ID|号)?\s*:?\s*#\s*(\d+)(?!\w)/gi)) referenced.add(Number(match[1]))
  const projects = db.prepare('SELECT id,name FROM projects').all()
    .filter(p => referenced.has(p.id) || (projectLabel(p.name) !== '登记项目' && history.includes(String(p.name)) &&
      !alias.test(String(p.name))))
    .map(p => ({ id: Number(p.id), name: projectLabel(p.name) }))
  const self = workbenchProject(db)
  const held = questions.some(independentChoice)
  const recordOnly = (text: string) => record.test(text) || deferExecution(text)
  const relevant = subject.test(history) || feature.test(history) || (self && referenced.has(self.id))
  // A reply can veto an ambiguous short assent, never introduce a target.
  const short = assent.test(latest)
  const undecided = short && (/还是|二选一|哪个|哪种|哪一|两种方案|选项[一A]|也可以.{0,6}(?:实施|开发|调研|先)|或者.{0,10}(?:调研|开发|实现|项目)/.test(previousReply ?? '') ||
    questions.slice(1).some(q => advisory.test(q) || management.test(q)))
  const declined = /(?:先别|不要|暂不|别|不必|停止|取消)(?:再|去|开始)?(?:做|改|推进|安排|交办)|打算|计划明天|假如|如果/
  const eligible = self && relevant && !held && !undecided && !unrelated.test(history) &&
    !advisory.test(latest) && !declined.test(latest) && !inquiry.test(latest) && !management.test(latest) && !/[?？]|(?:吗|么)呀?$|转述|引用/.test(latest) &&
    !namedElsewhere(history) &&
    !projects.some(p => p.id !== self.id) && ![...referenced].some(id => id !== self.id) &&
    (change.test(latest) || short || recordOnly(latest) || /交办|开工|推进|安排|去做/.test(latest))
  if (eligible && !projects.some(p => p.id === self.id)) projects.push(self)
  function resolve(projectId: number | null, goal: string, context: string, criteria = '') {
    if (held) return null
    if (projectId !== null && !projects.some(p => p.id === projectId)) throw Error('请核对本分支指定的登记项目')
    const inferredSubject = subject.test(history) && feature.test(goal) ? '工作台' : ''
    const development = eligible && !otherProject(db, [goal, context, criteria].join('\n'), self.id) &&
      developmentGoal(goal, [context, criteria, inferredSubject].join('\n'))
    if (projectId === null) return development ? self.id : null
    if (projectId === self?.id && !development && (advisory.test(latest) || management.test(latest) ||
        (!referenced.has(projectId) && !history.includes(self.name)))) return null
    return projectId
  }
  return { projects, resolve, recordOnly: recordOnly(latest) || (short && recordOnly(questions[1] ?? '')),
    selfId: eligible ? self.id : undefined }
}
