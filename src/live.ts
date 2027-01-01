import { sampleNow } from './sqlite-lock.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { Express } from 'express'
import type { AgentSession, AgentSessionEvent, JsonAgentSessionEvent } from '@earendil-works/pi-coding-agent'
import { trackPiUsage, trackUsage, mountUsage, type PiUsageSource } from './usage.ts'
import type { openPiExecution } from './pi-execution.ts'

type Kind = 'mail' | 'run'
type Note = { label: string; detail: string; state?: 'active' | 'error' | 'sent' | 'waiting' | 'unknown'; requestId?: string }
export type LiveView = { text: string; phase: string; notes: Note[]; canSend: boolean; started: number; done: boolean }
type Active = {
  view: LiveView
  listeners: Set<() => void>
  enqueue: (mode: 'steer' | 'followUp', text: string, requestId: string) => Promise<void>
}
const instances = new WeakMap<DatabaseSync, Map<string, Active>>()

export function mountLive(app: Express, db: DatabaseSync) {
  mountUsage(app, db)
  const active = new Map<string, Active>()
  instances.set(db, active)
  db.exec(`CREATE TABLE IF NOT EXISTS execution_views (
    key TEXT PRIMARY KEY, snapshot TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS compact_next (key TEXT PRIMARY KEY) STRICT`)
  function snapshot(key: string): LiveView | undefined {
    const row = db.prepare('SELECT snapshot FROM execution_views WHERE key=?').get(key)
    if (!row) return
    const view: LiveView = JSON.parse(String(row.snapshot))
    if (!view.done) finish(view, '执行已中断')
    return view
  }
  app.get('/api/live/:kind/:id', (req, res) => {
    const key = `${req.params.kind}:${req.params.id}`
    const current = active.get(key)
    const view = current?.view ?? snapshot(key)
    if (view) return res.json(view)
    // The page can poll between enqueueing a letter and opening its Pi session.
    if (req.params.kind === 'mail' && /^[1-9]\d*$/.test(req.params.id)) {
      const pending = db.prepare("SELECT status,createdAt FROM mail WHERE id=? AND status IN ('queued','running')").get(req.params.id)
      if (pending) return res.json({ text: '', notes: [], started: Date.parse(String(pending.createdAt)),
        phase: pending.status === 'queued' ? '等待处理' : '正在准备', canSend: false, done: false } satisfies LiveView)
    }
    res.sendStatus(404)
  })
  app.get('/api/live/:kind/:id/stream', (req, res) => {
    const current = active.get(`${req.params.kind}:${req.params.id}`)
    if (!current) return res.sendStatus(204)
    res.set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })
    const send = () => {
      if (res.writableNeedDrain && !current.view.done) return
      res.write(`data: ${JSON.stringify(current.view)}\n\n`)
      if (current.view.done) res.end()
    }
    current.listeners.add(send)
    res.once('close', () => current.listeners.delete(send))
    send()
  })
  app.post('/api/live/:kind/:id', async (req, res) => {
    const { mode, text, requestId } = req.body ?? {}
    const current = active.get(`${req.params.kind}:${req.params.id}`)
    if (!current?.view.canSend) return res.status(409).send('这一轮已结束或尚未开始，请在对话中继续。')
    if (!['steer', 'followUp'].includes(mode) || typeof text !== 'string' || !text.trim() || text.length > 8000 ||
      typeof requestId !== 'string' || !requestId || requestId.length > 100) return res.status(400).send('请核对补充内容')
    await current.enqueue(mode, text.trim(), requestId)
    res.json(current.view)
  })
  // Pi's compact() aborts a live turn. Apply a manual request only to the next
  // writer that successfully opens the selected checkpoint, never to another branch.
  app.post('/api/live/:kind/:id/compact', (req, res) => {
    const { kind, id } = req.params
    const table = kind === 'mail' ? 'mail' : kind === 'run' ? 'runs' : null
    if (!table || !db.prepare(`SELECT 1 FROM ${table} WHERE id=? AND status='succeeded' AND sessionLeaf IS NOT NULL`).get(id)) {
      return res.status(409).send('只能压缩已完成且可继续的会话。')
    }
    const key = `${kind}:${id}`
    if (req.body?.cancel === true) db.prepare('DELETE FROM compact_next WHERE key=?').run(key)
    else db.prepare('INSERT OR IGNORE INTO compact_next VALUES(?)').run(key)
    res.json({ scheduled: req.body?.cancel !== true })
  })
  app.get('/api/live/:kind/:id/compact', (req, res) => {
    res.json({ scheduled: !!db.prepare('SELECT 1 FROM compact_next WHERE key=?').get(`${req.params.kind}:${req.params.id}`) })
  })
}

function instruction(note: Note) {
  return `${note.label}（仅针对当前执行，不改变交付、验收或上线状态）：\n${note.detail}`
}

function finish(view: LiveView, phase: string) {
  view.canSend = false
  view.done = true
  view.phase = phase
  for (const note of view.notes) if (note.state === 'waiting' || note.state === 'active') note.state = 'unknown'
}

type LiveExecution = PiUsageSource & Pick<Awaited<ReturnType<typeof openPiExecution>>, 'send' | 'compact'>

export function observePiExecution(db: DatabaseSync, kind: Kind, id: string | number,
  signal: AbortSignal, interactive = true, structured = false) {
  let binding: Promise<void> | undefined
  let closing: Promise<void> | undefined
  let view: ReturnType<typeof observeView> | undefined
  let usage: Awaited<ReturnType<typeof trackPiUsage>> | undefined
  async function attach(execution: LiveExecution) {
    if (!instances.has(db)) return
    usage = await trackPiUsage(db, execution, kind, id)
    view = observeView(db, kind, id, signal, interactive, structured,
      (mode, text) => execution.send({ text }, mode), () => execution.compact())
  }
  async function detach() {
    // The caller handles bind failures. Cleanup still owns any samples already opened.
    if (!view) await binding?.catch(() => {})
    view?.close()
    await usage?.close()
  }
  return {
    onEvent(event: JsonAgentSessionEvent) {
      if (closing) return
      usage?.onEvent(event)
      view?.onEvent(event)
    },
    async bind(execution: LiveExecution) {
      if (binding || closing) throw Error('本次执行已绑定或结束')
      binding = attach(execution)
      await binding
    },
    async compact(parent?: string | number | null) { await view?.compact(parent) },
    close() { return closing ??= detach() },
  }
}

export function observeExecution(db: DatabaseSync, session: AgentSession, kind: Kind, id: string | number,
  signal: AbortSignal, interactive = true, structured = false) {
  if (!instances.has(db)) return { close() {}, async compact() {} }
  const stopCounting = trackUsage(db, session, kind, id)
  const view = observeView(db, kind, id, signal, interactive, structured, async (mode, text) => {
    if (!session.isStreaming) throw Error('当前无法追加，请稍后再试。')
    await session[mode](text)
  }, async () => {
    try { await session.compact() }
    catch (error) { session.setAutoCompactionEnabled(false); throw error }
  })
  const unsubscribe = session.subscribe(view.onEvent)
  const abort = () => session.abortCompaction()
  signal.addEventListener('abort', abort, { once: true })
  return {
    compact: view.compact,
    close() {
      signal.removeEventListener('abort', abort)
      unsubscribe()
      view.close()
      stopCounting()
    },
  }
}

function observeView(db: DatabaseSync, kind: Kind, id: string | number, signal: AbortSignal,
  interactive: boolean, structured: boolean, send: (mode: 'steer' | 'followUp', text: string) => Promise<void>,
  compact: () => Promise<void>) {
  const active = instances.get(db)!
  const key = `${kind}:${id}`
  const view: LiveView = { text: '', notes: [], started: Date.now(), done: false, canSend: false, phase: '正在准备' }
  const tools = new Map<string, Note>()
  const listeners = new Set<() => void>()
  const save = db.prepare('INSERT OR REPLACE INTO execution_views VALUES(?,?)')
  let timer: NodeJS.Timeout | undefined
  function publish() {
    clearTimeout(timer)
    timer = undefined
    for (const send of listeners) send()
  }
  function checkpoint() {
    // Keep full history in Pi. This bounded view is for reconnects, not for resubmission.
    if (view.notes.length > 80) view.notes = view.notes.filter((n,i,a) => n.requestId || n.state === 'active' || i >= a.length - 60)
    try { sampleNow(db, () => save.run(key, JSON.stringify({ ...view, text: view.done ? '' : view.text.slice(-16000) }))) }
    catch { console.warn('执行过程快照暂未保存') }
    publish()
  }
  const pending = new Map<string, Note>()
  async function enqueue(mode: 'steer' | 'followUp', text: string, requestId: string) {
    const previous = view.notes.find(n => n.requestId === requestId)
    if (previous) {
      if (previous.detail !== text || previous.state === 'error' || (previous.label === '纠正方向') !== (mode === 'steer')) throw Error('补充内容已改变，请重新发送。')
      return
    }
    if (!view.canSend || signal.aborted || pending.size >= 20 || view.notes.filter(n => n.requestId).length >= 80) throw Error('当前无法追加，请稍后再试。')
    const label = mode === 'steer' ? '纠正方向' : '后续要求'
    const note: Note = { label, requestId, detail: text, state: 'waiting' }
    const input = instruction(note)
    view.notes.push(note)
    pending.set(requestId, note)
    checkpoint()
    try { await send(mode, input) }
    catch (error) {
      if (pending.delete(requestId) && !view.done) {
        note.state = signal.aborted ? 'unknown' : 'error'
        checkpoint()
      }
      throw error
    }
  }
  active.set(key, { view, listeners, enqueue })
  function onEvent(event: AgentSessionEvent | JsonAgentSessionEvent) {
    if (event.type === 'message_update') {
      if (event.assistantMessageEvent.type === 'text_delta') {
        if (!structured) view.text += event.assistantMessageEvent.delta
        view.phase = '正在回复'
      } else if (event.assistantMessageEvent.type === 'thinking_delta') view.phase = '正在思考'
      timer ??= setTimeout(publish, 70)
      return
    }
    if (event.type === 'agent_start') {
      view.phase = '等待模型'
      view.canSend = interactive && !signal.aborted
    } else if (event.type === 'message_start' && event.message.role === 'user') {
      const content = event.message.content
      const text = typeof content === 'string' ? content : content.find(p => p.type === 'text')?.text
      for (const [requestId, note] of pending) {
        if (text !== instruction(note)) continue
        pending.delete(requestId)
        note.state = 'sent'
        break
      }
    } else if (event.type === 'message_start' && event.message.role === 'assistant') {
      if (view.text) view.notes.push({ label: '上一段回复', detail: view.text.slice(0, 16000) })
      view.text = ''
      view.phase = '等待模型'
      view.canSend = interactive && !signal.aborted
    } else if (event.type === 'tool_execution_start') {
      const note: Note = { label: event.toolName, detail: '', state: 'active' }
      tools.set(event.toolCallId, note)
      view.notes.push(note)
      view.phase = `正在调用 ${event.toolName}`
    } else if (event.type === 'tool_execution_end') {
      const note = tools.get(event.toolCallId)
      if (!note) return
      tools.delete(event.toolCallId)
      note.state = event.isError ? 'error' : 'sent'
      const result = event.toolName === 'consult' ? '咨询内容保留在原信箱'
        : event.toolName === 'mcp_call' ? '外部调用结果不在此处展开展示'
        : event.toolName === 'read_mail_attachment' ? '附件内容保留在原消息'
        : event.result.content
        ?.map((part: { text?: string }) => part.text).filter(Boolean).join('\n') ?? ''
      note.detail = result.length > 3000 ? result.slice(0, 3000) + '…（节选）' : result
      view.phase = '正在处理工具结果'
    } else if (event.type === 'compaction_start') {
      view.canSend = false
      view.phase = '正在压缩上下文'
    } else if (event.type === 'compaction_end') {
      view.notes.push({ label: '上下文压缩', state: event.errorMessage ? 'error' : undefined, detail: event.errorMessage ?? (event.aborted ? '已取消' : '已完成') })
      view.phase = '正在准备'
    } else if (event.type === 'agent_end') view.canSend = false
    else return
    checkpoint()
  }
  return {
    onEvent,
    async compact(parent?: string | number | null) {
      if (!parent || view.done) return
      signal.throwIfAborted()
      if (!db.prepare('DELETE FROM compact_next WHERE key=?').run(`${kind}:${parent}`).changes) return
      try { await compact() }
      catch (error) {
        view.notes.push({ label: '未压缩，沿用原上下文', detail: String(error), state: 'error' })
        checkpoint()
      }
      signal.throwIfAborted()
    },
    close() {
      active.delete(key)
      finish(view, '执行结束')
      checkpoint()
    },
  }
}
