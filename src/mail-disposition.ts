import type { DatabaseSync } from 'node:sqlite'
import { Type, type Static } from 'typebox'
import type { HandoffHost, prepareHandoff } from './handoff.ts'
import { brief } from './handoff-schema.ts'
import { readInvestment, type Investment } from './investment.ts'
import { digest } from './mail-control.ts'
import { canReview, recordPost } from './board.ts'
import type { Mail } from './mail.ts'
import { mailTargets } from './mail-targets.ts'
import { matchesReference } from './mail-references.ts'
import type { FeedbackAttempt } from './model.ts'
import { readVersion } from './artifacts/versions.ts'
import type { Anchor } from './artifacts/contract.ts'
import { requirementVersions } from './requirement-checks.ts'

const strict = { additionalProperties: false }
const text = Type.String({ pattern: '\\S', maxLength: 600 })
const id = Type.Integer({ minimum: 1 })
export const inspection = {
  reference: Type.Optional(id), referenceMailId: Type.Optional(id), task: Type.Optional(id), runId: Type.Optional(text),
}
type Inspection = { reference?: number; referenceMailId?: number; task?: number; runId?: string }
const limits = Type.Optional(Type.Array(text, { uniqueItems: true, maxItems: 8 }))
export const disposition = {
  scope: text, start: Type.Optional(Type.Integer({ minimum: 0 })),
  action: Type.Union([
    Type.Object({ kind: Type.Literal('discuss') }, strict),
    Type.Object({ kind: Type.Literal('create'), brief: Type.Omit(brief, ['context','criteria']), reference: Type.Optional(id),
      referenceMailId: Type.Optional(id), limits }, strict),
    Type.Object({ kind: Type.Literal('feedback'), stamp: text, subject: text, limits }, strict),
    Type.Object({ kind: Type.Literal('change'), stamp: text, key: text, text }, strict),
    Type.Object({ kind: Type.Literal('evidence'), stamp: text, text }, strict),
    Type.Object({ kind: Type.Literal('reuse'), stamp: text }, strict),
    Type.Object({ kind: Type.Literal('clarify'), question: text }, strict),
  ]),
}
type Action = Static<typeof disposition.action>
export type Disposition = {
  scope: string; start: number; kind: Action['kind']; message: string; taskId?: number; runId?: string; sourceRunId?: string; reference?: number; referenceMailId?: number; entryId?: number
  investment?: Investment
}

export function installDispositions(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS mail_dispositions (
    mailId INTEGER NOT NULL REFERENCES mail, start INTEGER NOT NULL, end INTEGER NOT NULL,
    signature TEXT NOT NULL, target TEXT, taskId INTEGER REFERENCES tasks, runId TEXT REFERENCES runs, receipt TEXT NOT NULL,
    PRIMARY KEY(mailId,start), UNIQUE(mailId,target)
  ) STRICT`)
}

export function originalLetter(db: DatabaseSync, mail: Mail, branch: Mail[]) {
  let source = mail
  for (const prior of branch) {
    if (db.prepare('SELECT requestId FROM mail WHERE id=?').get(source.id)?.requestId !== 'continue-mail:' + prior.id) break
    source = prior
  }
  return source
}

export function mailScopes(db: DatabaseSync, host: HandoffHost, handoff: ReturnType<typeof prepareHandoff>, source: Mail, branch: Mail[]) {
  const targets = mailTargets(db, source, branch)
  const quoted = [...source.question.matchAll(/^\s*>.*$|(`{3,}|~{3,})[\s\S]*?(?:\1|(?![\s\S]))|`[^`]*`|“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"]*"|'[^']*'/gm)]
  function locate(value: string, start?: number, discussion = false) {
    const at = start ?? source.question.indexOf(value)
    if (at < 0 || !source.question.startsWith(value, at) || (start === undefined && source.question.lastIndexOf(value) !== at) ||
        !discussion && quoted.some(m => at < m.index + m[0].length && m.index < at + value.length)) {
      throw Error('请从当前原信逐字摘录连续的非引文范围。重名需注明 start（从 0 起的 UTF-16 位置）')
    }
    return at
  }
  const inspected = new Map<string, { input: Inspection; taskId: number; runId?: string }>()
  function target(input: Inspection) {
    let { task: taskId, runId } = input
    let anchor: Anchor | undefined
    let passage: FeedbackAttempt['passage']
    if (input.reference) {
      const ref = targets.reference(input.reference, input.referenceMailId)
      if (ref?.kind === 'document') {
        const version = readVersion(db, ref)
        if (!version.runId) throw Error('此作品不是工作交付')
        taskId = version.taskId
        runId = version.runId
        const block = version.draft.sections.find(s => s.id === ref.sectionId)?.blocks.find(b => b.id === ref.blockId)
        if (!block || !('text' in block) || !block.text.startsWith(ref.excerpt, ref.start)) throw Error('原件已变化')
        const line = (end: number) => block.text.slice(0, end).split(/\r\n?|\n/).length
        anchor = { runId, sectionId: ref.sectionId, blockId: ref.blockId, range: { kind: block.kind === 'code' ? 'code' : 'text',
          startLine: line(ref.start), endLine: line(ref.start + ref.excerpt.length - 1) } }
      } else if (ref?.kind === 'evidence' || ref?.kind === 'work') {
        taskId = ref.taskId
        if (ref.kind === 'evidence') {
          runId = ref.runId
          if (ref.excerpt) {
            if (!matchesReference(db, ref)) throw Error('所选证据已变化，需重新核对交付和选段')
            passage = { runId, part: ref.part ?? 'output', start: ref.start, excerpt: ref.excerpt }
          }
        }
      } else throw Error('引用没有对应工作')
    }
    if (!taskId) throw Error('请指明工作或选段')
    targets.check(taskId, runId)
    const { task, progress } = host.workInfo.detail(taskId, runId)
    const resources = db.prepare('SELECT stamp FROM project_scopes WHERE id=?').get(task.projectId)
    const stamp = digest([source.id, taskId, runId, input.reference, input.referenceMailId, task.projectId, resources, task.teamChanges, task.workRevision,
      task.closedAt, task.canceledAt, task.archivedAt, task.board.at(-1)?.id, requirementVersions(task.requirements!),
      task.runs.map(r => [r.id,r.status,r.rejectedAt])])
    return { stamp, task, runId, progress, anchor, passage }
  }
  function inspect(input: Inspection, allowed: Set<number>) {
    if (!Object.keys(input).length) return targets.candidates()
    if ((input.reference && (input.task || input.runId)) || (input.referenceMailId && !input.reference)) throw Error('引用与指定工作请分别核对')
    if (!input.reference && (!input.task || !allowed.has(input.task) && !targets.explicit.has(input.task) && !branch.some(m => m.dispositions?.some(r => r.taskId === input.task))))
      throw Error('只能核对本话题指定、承接或检索的工作')
    const { task, runId, stamp, progress } = target(input)
    inspected.set(stamp, { input, taskId: task.id, runId })
    return { stamp, taskId: task.id, runId, goal: task.goal, owner: task.owner, ...progress,
      investment: readInvestment(db, 'task', task.id),
      requirements: task.requirements?.map(({ key, decision, text }) => ({ key, decision, text })) }
  }
  async function dispose({ scope, start, action }: { scope: string; start?: number; action: Action }, signal: AbortSignal) {
    const at = locate(scope, start, action.kind === 'discuss')
    const end = at + scope.length
    const overlaps = db.prepare('SELECT * FROM mail_dispositions WHERE mailId=? AND start<? AND end>?')
    // Verify the inspected original outside the write transaction. Recheck receipt and stamp inside it.
    if (action.kind === 'feedback' && !overlaps.get(source.id, end, at)) {
      const selected = inspected.get(action.stamp)
      if (selected?.runId) await host.verifyMaterials(selected.taskId, selected.runId)
      signal.throwIfAborted()
    }
    let launch: (() => void) | undefined
    const result = host.transaction(() => {
      const signature = digest(action)
      const prior = overlaps.get(source.id, end, at)
      if (prior) {
        if (prior.start === at && prior.end === end && prior.signature === signature) return JSON.parse(String(prior.receipt)) as Disposition
        throw Error('该范围已有处置，请重读回执')
      }
      let identity: string | null = null
      const receipt: Disposition = { scope, start: at, kind: action.kind, message: '仅答复，未改工作' }
      if ('limits' in action) for (const limit of action.limits ?? []) {
        const pos = locate(limit)
        if (overlaps.get(source.id, pos + limit.length, pos)) throw Error('不能把其他范围里的文字用作限制')
      }
      const subject = action.kind === 'create' ? action.brief.goal.trim() : action.kind === 'feedback' ? action.subject :
        'text' in action ? action.text : undefined
      if (subject && (!scope.includes(subject) || !/[\p{L}\p{N}]/u.test(scope.replace(subject, ''))))
        throw Error('请分别指出原信中的交代和具体对象，不从应答或材料推断')
      if (action.kind === 'create') {
        const ref = action.reference ? targets.reference(action.reference, action.referenceMailId) : undefined
        if ((action.reference || action.referenceMailId) && !ref) throw Error('请核对原信材料编号')
        const { brief, owner } = handoff.prepare({ ...action.brief, goal: action.brief.goal.trim(), context: ref?.excerpt ?? '',
          criteria: [scope, ...action.limits ?? []].join('\n') })
        receipt.reference = action.reference
        receipt.referenceMailId = action.referenceMailId
        identity = digest(['create', brief.projectId, brief.goal.trim(), ref])
        if (db.prepare('SELECT 1 FROM mail_dispositions WHERE mailId=? AND target=?').get(source.id, identity))
          throw Error('原信已承接此目标，请重读回执')
        const start = brief.mode === 'start'
        const created = host.create(`${source.id}:${at}`, brief, start)
        launch = created.launch
        receipt.taskId = created.taskId
        receipt.runId = created.runId
        receipt.investment = readInvestment(db, 'task', created.taskId)
        receipt.message = `${brief.goal} · ${start ? owner + '负责' : '仅建档'}`
      }
      if (action.kind === 'clarify') receipt.message = '待决问题：' + action.question
      if ('stamp' in action) {
        const input = inspected.get(action.stamp)?.input
        if (!input) throw Error('请先用 mail_inspect 核对')
        const { task, runId, stamp, anchor, passage } = target(input)
        if (action.stamp !== stamp) throw Error('工作已变化，请重读')
        if (task.canceledAt || task.archivedAt) throw Error('目标已取消或归档')
        receipt.taskId = task.id
        receipt.sourceRunId = runId
        receipt.reference = input.reference
        receipt.referenceMailId = input.referenceMailId
        const requestId = `mail:${source.id}:${at}`
        switch (action.kind) {
          case 'feedback': {
            if (!runId || handoff.selection.recordOnly) throw Error('无法继续，请核对所读版本和当前状态')
            if (!input.reference && targets.explicit.get(task.id)?.size) throw Error('请按 reference 核对所读版本与原选段')
            const instruction = [scope, ...action.limits ?? []].join('；')
            identity = digest(['feedback', task.id, runId, anchor, passage, instruction])
            const job = host.respond(task, runId, instruction, requestId, { anchor, passage })
            launch = job.launch
            receipt.runId = job.id
            receipt.message = `已要求${task.owner}回应所选交付`
            break
          }
          case 'change': {
            const item = task.requirements?.find(r => r.key === action.key && r.sourceId === task.id)
            if (!item || task.closedAt) throw Error('请核对当前工作和要求')
            const change = host.change(task.id, { key: item.key, decision: item.decision, text: action.text })
            receipt.entryId = change.decision ?? undefined
            receipt.message = `要求已记录：${item.text} → ${action.text}，未启动`
            identity = digest(['change', task.id, item.key])
            break
          }
          case 'evidence': {
            if (runId && !canReview(db, task.id)) throw Error('当前不能给所选版本补证')
            const post = recordPost(db, task.id, requestId, 'note', action.text, runId ?? null)
            if (!post) throw Error('留言已变化，请重读')
            receipt.entryId = post.id
            receipt.message = '已补充依据，未改要求'
            identity = digest(['evidence', task.id, runId, action.text])
            break
          }
          case 'reuse':
            receipt.message = '沿用原工作，未重复启动'
            receipt.runId = runId
            break
        }
      }
      db.prepare('INSERT INTO mail_dispositions VALUES (?,?,?,?,?,?,?,?)')
        .run(source.id, at, end, signature, identity, receipt.taskId ?? null, receipt.runId ?? null, JSON.stringify(receipt))
      return receipt
    })
    launch?.()
    return result
  }
  return { inspect, dispose, source }
}
