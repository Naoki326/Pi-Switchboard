import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { defineTool, parseSkillBlock, type SessionEntry, type SessionManager } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { BoardEntry } from './model.ts'
import { boardRecord, sharedContext } from './board.ts'
import type { OwnerBinding } from './control-host.ts'

export interface WorkContext {
  answerOnly?: boolean
  submission?: import('./submissions.ts').Handback & { report: string }
  completion?: { conclusion: string; submission: WorkContext['submission']; report: NonNullable<WorkContext['feedback']>['report'] }
  owner?: OwnerBinding
  isolated?: boolean
  feedback?: import('./feedback.ts').FeedbackWork
  feedbackCheck?: import('./feedback.ts').FeedbackCheck
  brief: string
  requirements: string
  team: string
  handovers: string
  teamAtInput?: () => Pick<WorkContext, 'team' | 'handovers'> | undefined
  materials: string
  board: () => BoardEntry[]
  selected?: string | null
  requestEntry?: number
  priorRequest: string
  delivery?: string
  version?: string
  patch?: string
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const boardKey = (entry: BoardEntry) => 'board:' + entry.id
const boardVersion = (entry: BoardEntry) => digest(boardRecord(entry))
type Receipt = { hash: string; changes: Record<string, string> }
export type MethodInput = { name: string; entry: string } | { prefix: string }

export function boardResult(text: string, entries: BoardEntry[]) {
  const changes = Object.fromEntries(entries.map(e => [boardKey(e), boardVersion(e)]))
  return { content: [{ type: 'text' as const, text }], details: { hash: digest(text), changes } }
}

export function workReader(db: DatabaseSync, id: string, work: WorkContext, branch?: readonly SessionEntry[]) {
  const history = (entries: readonly SessionEntry[]) => entries.flatMap(e =>
    e.type === 'custom' && e.customType === 'switchboard.run' ? [String(e.data)] : [])
  const selected = branch && history(branch)
  return defineTool({
    name: 'read_board', label: '查看黑板',
    description: '按需核实工作记录，压缩摘要不是原始依据。board（默认）：共享发言、决定、问题和答复，按 beforeId 向前翻页或用 entryId 查单条；work：目标、要求、交接和所选成果；patch：接续版本差异；history：本分支执行清单，按 beforeRunId 向前翻页，指定 runId 核对原意见与结果。',
    parameters: Type.Object({
      section: Type.Optional(Type.Enum(['board', 'work', 'patch', 'history'])), runId: Type.Optional(Type.String()),
      beforeRunId: Type.Optional(Type.String()), beforeId: Type.Optional(Type.Integer()), entryId: Type.Optional(Type.Integer()),
    }),
    async execute(_, { section = 'board', runId, beforeRunId, beforeId, entryId }, _signal, _update, ctx) {
      const pageSize = 40
      if (section === 'board') {
        const entries = work.board().filter(e => entryId !== undefined ? e.id === entryId : beforeId === undefined || e.id < beforeId)
        let start = entries.length
        let remaining = 12000
        while (start > 0 && entries.length - start < pageSize) {
          remaining -= boardRecord(entries[start - 1]).length
          if (remaining < 0 && start < entries.length) break
          start--
        }
        const page = entries.slice(start)
        const more = start ? `\n更早记录请用 beforeId=${page[0].id}` : ''
        const empty = entryId === undefined && beforeId === undefined ? '还没有发言' : '没有匹配的发言'
        return boardResult((sharedContext(page) || empty) + more, page)
      }
      const result = (text: string) => boardResult(text, [])
      if (section === 'patch') return result(work.patch ?? '没有接续差异')
      if (section === 'work') return result([work.brief, work.team, work.handovers, work.materials, work.version,
        work.selected && '所选执行：' + work.selected, work.delivery, work.priorRequest].filter(Boolean).join('\n'))
      const ids = [...(selected ?? history(ctx.sessionManager.getBranch())), id]
      const fields = runId ? ',question,assignment,output,error' : ''
      const read = db.prepare(`SELECT id,sourceRunId,revision,replyTo,status${fields} FROM runs
        WHERE id=? AND taskId=(SELECT taskId FROM runs WHERE id=?)`)
      if (runId) {
        const record = ids.includes(runId) && read.get(runId, id)
        return result(record ? JSON.stringify([record]) : '本分支没有该执行')
      }
      const end = beforeRunId === undefined ? ids.length : ids.indexOf(beforeRunId)
      if (end <= 0 || (beforeRunId && !read.get(beforeRunId, id))) return result('本分支没有更早的执行')
      const records = []
      for (let i = end - 1; i >= 0; i--) {
        const record = read.get(ids[i], id)
        if (!record) continue
        if (records.length === pageSize) return result(JSON.stringify({ records, beforeRunId: records[0].id }))
        records.unshift(record)
      }
      return result(JSON.stringify(records))
    },
  })
}

function messageText(entry: SessionEntry) {
  if (entry.type !== 'message' || !('content' in entry.message)) return
  const content = entry.message.content
  return typeof content === 'string' ? content : content[0]?.type === 'text' ? content[0].text : undefined
}

// The marker precedes prompt(), which may compact or invoke extensions.
// Only the first user message before the next marker can confirm this attempt.
function matchAttempt(entries: SessionEntry[], index: number) {
  const marker = entries[index]
  if (marker?.type !== 'custom' || marker.customType !== 'switchboard.attempt') return
  const receipt = marker.data as Receipt & { id: string; method?: MethodInput }
  for (let i = index + 1; i < entries.length; i++) {
    const entry = entries[i]
    if (entry.type === 'custom' && entry.customType === 'switchboard.attempt') return
    if (entry.type === 'message' && entry.message.role === 'user') {
      const text = messageText(entry)
      if (text === undefined) return
      let original = text
      const { method } = receipt
      if (method && 'prefix' in method) {
        if (!text.startsWith(method.prefix)) return
        original = text.slice(method.prefix.length)
      } else if (method) {
        const block = parseSkillBlock(text)
        if (!block || block.name !== method.name || block.location !== method.entry) return
        original = block.userMessage ?? ''
      }
      if (digest(original) !== receipt.hash) return
      // Board projection checks the native message, while delivery records the original request.
      return { receipt: method ? { ...receipt, hash: digest(text) } : receipt, messageId: entry.id }
    }
  }
}

export function receivedAttempt(entries: SessionEntry[], id: string) {
  const last = entries.findLastIndex(e => e.type === 'custom' && e.customType === 'switchboard.attempt')
  return matchAttempt(entries, last)?.receipt.id === id
}

// Use the raw path to the selected Run, not the compacted projection, file tail
// or latest board id. Apply receipts in message order: a tool may have read a
// newer version of the same question during the Run.
function received(branch: SessionEntry[], current: Map<string, string>) {
  const prompts = new Map<string, Receipt>()
  for (const [index, entry] of branch.entries()) {
    const attempt = matchAttempt(branch, index)
    if (attempt) prompts.set(attempt.messageId, attempt.receipt)
    if (entry.type === 'custom' && entry.customType === 'switchboard.context') {
      const receipt = entry.data as Receipt & { messageId: string }
      prompts.set(receipt.messageId, receipt)
    }
  }
  const seen = new Map<string, string>()
  let restoreRequirements = false
  for (const entry of branch) {
    // Raw receipts still prevent replaying old board posts. A summary, however,
    // cannot stand in for the exact requirements in the next model request.
    if (entry.type === 'compaction') restoreRequirements = true
    if (entry.type !== 'message') continue
    const message = entry.message
    const receipt = message.role === 'user' ? prompts.get(entry.id) :
      message.role === 'toolResult' && !message.isError && ['read_board', 'post_board', 'request_review'].includes(message.toolName)
        ? message.details as Receipt | undefined : undefined
    if (!receipt) continue
    const text = messageText(entry) ?? ''
    const intact = digest(text) === receipt.hash
    for (const [key, value] of Object.entries(receipt.changes)) {
      // A partial message proves only the individual records still present.
      const record = current.get(key)
      if (intact || (record && text.includes(record))) {
        seen.set(key, value)
        if (key === 'brief' || key === 'requirements') restoreRequirements = false
      }
    }
  }
  return { seen, restoreRequirements }
}

// A verified input may still omit the dispatched requirements. Only a matching
// brief or an explicit refresh after the last summary can attest to this version.
export function receivedRequirements(branch: SessionEntry[], work: WorkContext) {
  const start = branch.findLastIndex(entry => entry.type === 'compaction') + 1
  const { seen } = received(branch.slice(start), new Map())
  return seen.get('brief') === digest(work.brief) || seen.get('requirements') === digest(work.requirements)
}

export function runContext(manager: SessionManager, work: WorkContext, request: string) {
  const branch = manager.getBranch()
  const continuing = branch.some(e => e.type === 'custom' && ['switchboard.run', 'switchboard.attempt'].includes(e.customType))
  // Freeze the public team seen by this prompt and read_board, not a new owner binding.
  const transfer = work.teamAtInput?.()
  if (transfer) {
    work.team = transfer.team
    work.handovers = transfer.handovers
  }
  const board = work.board()
  const current = new Map([['brief', work.brief], ['team', work.team], ['handovers', work.handovers], ['materials', work.materials]])
  for (const entry of board) current.set(boardKey(entry), boardRecord(entry))
  const { seen, restoreRequirements } = received(branch, current)
  if (restoreRequirements && seen.get('brief') === digest(work.brief)) {
    current.set('requirements', work.requirements)
    seen.delete('requirements')
  }
  const changes: Record<string, string> = {}
  for (const [key, text] of current) {
    const hash = digest(text)
    if (text && seen.get(key) !== hash) changes[key] = hash
  }
  // Answering a question or continuing after acceptance records the request
  // on the board too. Count that row once, via the explicit request.
  const entries = board.filter(e => changes[boardKey(e)] && e.id !== work.requestEntry)
  const parts = [work.version, !continuing && work.patch, changes.brief && work.brief, changes.requirements && work.requirements,
    changes.team && work.team, changes.handovers && work.handovers, changes.materials && work.materials,
    !continuing && work.delivery, !continuing && work.priorRequest, sharedContext(entries), request]
  const prompt = parts.filter(Boolean).join('\n').trim()
  function confirm() {
    if (!Object.keys(changes).length) return
    const entry = manager.getBranch().slice(branch.length).find(e => e.type === 'message' && e.message.role === 'user')
    if (!entry) return
    const text = messageText(entry) ?? ''
    if (text !== prompt) {
      for (const key of Object.keys(changes)) if (!text.includes(current.get(key)!)) delete changes[key]
    }
    manager.appendCustomEntry('switchboard.context', { messageId: entry.id, hash: digest(text), changes })
  }
  return { prompt, confirm, receipt: { hash: digest(prompt), changes } }
}
