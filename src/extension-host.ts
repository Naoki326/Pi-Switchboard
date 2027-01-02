import type { DatabaseSync } from 'node:sqlite'
import { stripVTControlCharacters as plain } from 'node:util'
import type { Express } from 'express'
import type { JsonAgentSessionEvent, SessionEntry, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { extensionCatalog, sessionPreferences } from './capabilities.ts'
import { extensionDialogs, mountDialogs } from './extension-dialogs.ts'
import { commandHistory, mailBranch } from './extension-history.ts'
import { openExtensions } from './extensions.ts'
import { extensionControls, extensionState, type FlagChange } from './extension-controls.ts'
import { codexFastPath, codexFastProviders, rootTask } from './codex-fast.ts'
import type { Options } from './choices.ts'
import type { Agent } from './model.ts'
import { performer } from './profiles.ts'

type Scope = { kind: 'task' | 'mail'; id: number } | { kind: 'draft'; id: string; fast: boolean }
type Dialogs = ReturnType<typeof extensionDialogs>
type Entry = { customType: string; data?: unknown; origin?: string }
type Channel = Awaited<ReturnType<typeof openExtensions>>
type Reply = Awaited<ReturnType<Channel['invoke']>>
type Target = { provider: string; model?: string; options?: Options }

// Live observation and replay share one projection. Never forward Pi's system
// sections, model metadata, thinking, tool calls/results or attachment bodies.
function observed(message: Extract<SessionEntry, { type: 'message' }>['message'], question?: string) {
  if (message.role !== 'user' && message.role !== 'assistant') return
  const { role, timestamp, content } = message
  const text = typeof content === 'string' ? content : content.flatMap(c => c.type === 'text' ? [{ type: c.type, text: c.text }] : [])
  return { role, timestamp, content: role === 'user' ? question ?? text : text }
}

function draftKey(agentId: number, draftId: unknown) {
  if (typeof draftId !== 'string' || !draftId) throw Error('请指定对话草稿')
  return `${agentId}:${draftId}`
}

export function attachDraft(db: DatabaseSync, agentId: number, draftId: unknown, mailId: number) {
  const from = 'draft:' + draftKey(agentId, draftId)
  db.prepare('UPDATE extension_state SET scope=? WHERE scope=?').run('mail:' + mailId, from)
  const sessions = commandSessions.get(db)!
  const active = sessions.get(from)
  if (active) {
    sessions.delete(from)
    sessions.set('mail:' + mailId, active)
  }
}

type Action =
  | { kind: 'catalog' | 'list' }
  | { kind: 'flag'; change: FlagChange }
  | { kind: 'shortcut'; id: string }
  | { kind: 'command'; name: string; args: string }

function parseAction({ command, shortcut, flag, catalog }: { command?: string; shortcut?: string; flag?: FlagChange; catalog?: boolean }): Action {
  if ([command, shortcut, flag, catalog || undefined].filter(value => value !== undefined).length > 1) {
    throw Error('请指定一项插件操作')
  }
  if (flag !== undefined) {
    if (typeof flag?.enabled !== 'boolean') throw Error('请指定插件开关及其开关值')
    return { kind: 'flag', change: flag }
  }
  if (shortcut !== undefined) return { kind: 'shortcut', id: shortcut }
  if (command !== undefined) {
    const match = typeof command === 'string' && /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(command.trim())
    if (!match) throw Error('请使用列表中的 /命令')
    return { kind: 'command', name: match[1], args: match[2] ?? '' }
  }
  return { kind: catalog ? 'catalog' : 'list' }
}

function taskScope(db: DatabaseSync, id: number): Scope {
  const task = db.prepare(`SELECT id FROM tasks WHERE id=(${rootTask})`).get(id)
  if (!task) throw Error('找不到工作')
  return { kind: 'task', id: Number(task.id) }
}

function stored(db: DatabaseSync, key: string): Entry[] {
  const row = db.prepare('SELECT entries FROM extension_state WHERE scope=?').get(key)
  const entries: Entry[] = JSON.parse(String(row?.entries ?? '[]'))
  return entries.filter(e => !e.customType.startsWith('switchboard.'))
}

// Only the host assigns provenance. Untagged entries belong to the original scope
// (including the draft); a branch can see its own entries and its ancestors' only.
function visible(entries: Entry[], path: string[]) {
  return entries.filter(e => !e.origin || path.includes(e.origin))
}

function record(db: DatabaseSync, key: string, channel: Channel, reply: Reply, seen: number, path: string[]) {
  const status = Object.create(null)
  for (const [name, text] of Object.entries(reply.status)) status[name] = text ? plain(text) : null
  const notices = reply.notices.map(plain)
  for (const { index, event, error } of reply.issues) {
    const owner = channel.entries[index]?.owner ?? '插件'
    const message = plain(`${owner} · ${event} · ${error}`)
    status[`error:${owner}:${event}`] = message
    notices.push(message)
  }
  const entries = stored(db, key)
  // A command may have waited for input while a tool committed to the same scope.
  // Only advance the sandbox cursor if its local order still matches the committed order.
  const offset = reply.added.length && visible(entries, path).length !== seen ? null : seen + reply.added.length
  for (const { customType, data } of reply.added) entries.push({ customType, data, origin: path.at(-1) })
  const changes = JSON.stringify(status)
  db.prepare(`INSERT INTO extension_state(scope,entries,status) VALUES (?,?,json_patch('{}',?))
    ON CONFLICT(scope) DO UPDATE SET entries=excluded.entries, status=json_patch(status,?)`)
    .run(key, JSON.stringify(entries), changes, changes)
  return { offset, output: { notices, status: Object.values(status).filter(Boolean), editorText: reply.editorText } }
}

export function extensionHost(db: DatabaseSync, dir: string, target: Target, scope: Scope) {
  const taskId = scope.kind === 'task' ? scope.id : undefined
  const prefs = sessionPreferences(dir, target.options)
  const fast = codexFastProviders.includes(target.provider) ? codexFastPath() : undefined
  if (scope.kind === 'task' && (fast || prefs.hasExtensions)) scope = taskScope(db, scope.id)
  const key = `${scope.kind}:${scope.id}`
  const table = scope.kind === 'task' ? 'tasks' : 'mail'
  const readFast = () => scope.kind === 'draft' ? scope.fast : !!db.prepare(`SELECT codexFast FROM ${table} WHERE id=?`).get(scope.id)?.codexFast
  async function open(signal: AbortSignal, production = false) {
    signal.throwIfAborted()
    const owners = await prefs.verify()
    if (fast && !production) owners.set(fast, 'Codex Fast')
    if (fast && production) {
      const issue = 'Codex Fast 的提供方钩子尚未接入受管出口，未启用'
      if (readFast()) throw Error(issue)
      db.prepare(`INSERT INTO extension_state(scope,status) VALUES (?,?)
        ON CONFLICT(scope) DO UPDATE SET status=json_patch(status,excluded.status)`).run(key, JSON.stringify({ 'error:fast': issue }))
    }
    if (!owners.size) return
    try { return await openExtensions(owners, signal) }
    catch (error) {
      if (signal.aborted || process.platform === 'darwin') throw error
      const names = [...new Set(owners.values())].join('、')
      throw Error(`扩展${production ? '执行' : '控制'}受阻（${names}）：${(error as Error).message}`, { cause: error })
    }
  }
  async function openTools(signal: AbortSignal, existing: string[] = [], dispatch?: {
    owner: { kind: 'run'; id: string } | { kind: 'mail'; id: number }
    check(): void
    interactive: boolean
  }) {
    const channel = await open(signal, true)
    if (!channel) return { tools: [], close: async () => {} }
    const controls = extensionControls(db, key, channel.entries)
    const path: string[] = []
    let closed = false
    let offset: number | null = 0
    let pending = Promise.resolve()
    const close = async () => {
      closed = true
      await channel.close()
    }
    const invoke = async (action: object, update?: Parameters<Channel['invoke']>[1], dialogs?: Dialogs) => {
      dispatch?.check()
      signal.throwIfAborted()
      if (closed) throw Error('插件已停止')
      const entries = visible(stored(db, key), path)
      const reply = await channel.invoke({ ...action, rebuild: offset === null, history: entries.slice(offset ?? 0), flags: controls.apply().values,
        model: target.model && { provider: target.provider, id: target.model } }, update, dialogs)
      dispatch?.check()
      signal.throwIfAborted()
      if (closed) throw Error('插件已停止')
      offset = record(db, key, channel, reply, entries.length, path).offset
      return reply.tool
    }
    try {
      if (dispatch?.owner.kind === 'run') path.push(dispatch.owner.id)
      const branch = dispatch?.owner.kind === 'mail' ? mailBranch(db, dispatch.owner.id) : undefined
      if (branch) path.push(...branch.map(m => String(m.id)))
      const question = branch && String(branch.at(-1)!.question)
      const tools = channel.entries.flatMap(({ owner, tools }) => tools.map(({ name, label, description, exposure, parameters }) => {
        if (existing.includes(name)) throw Error(`扩展 ${owner} 的工具 ${name} 与已有工具重名`)
        return {
          name, label, description, exposure, parameters, executionMode: 'sequential',
          async execute(call, params, abort, update) {
            const result = pending.then(async () => {
              abort?.throwIfAborted()
              abort?.addEventListener('abort', stop, { once: true })
              function stop() { void close().catch(() => {}) }
              try {
                const tool = await invoke({ kind: 'tool', call, params, name }, update)
                if (!tool) throw Error(`${owner} 未返回工具 ${name} 的结果`)
                return tool
              } finally { abort?.removeEventListener('abort', stop) }
            })
            pending = result.then(() => {}, () => {})
            return result
          },
        } satisfies ToolDefinition
      }))
      await invoke({ kind: 'start' })
      const beforeAgentStart = async (text: string) => {
        if (!dispatch || !channel.entries.some(e => e.events.includes('before_agent_start'))) return
        const title = taskId ? `工作 #${taskId}` : `私聊 #${scope.id}`
        const dialogs = dispatch.interactive ? extensionDialogs(db, title, signal) : undefined
        const panel = commandSessions.get(db)?.get(key)
        try {
          await invoke({ kind: 'before_agent_start', text: question ?? text }, undefined, dialogs)
          if (panel && taskId && panel.taskId === taskId && dispatch.owner.kind === 'run' && dialogs?.answered()) {
            panel.runId = dispatch.owner.id
          }
        } finally { dialogs?.stop() }
      }
      // Keep the execution stream synchronous. Deliver only this turn's completed
      // text messages after Pi has verified the answer, never provider or tool data.
      const observe = channel.entries.some(e => e.events.includes('message_end'))
      const messages: NonNullable<ReturnType<typeof observed>>[] = []
      function onEvent(event: JsonAgentSessionEvent) {
        if (!observe || event.type !== 'message_end') return
        const message = observed(event.message, messages.length ? undefined : question)
        if (message) messages.push(message)
      }
      async function afterPrompt() {
        if (messages.length) await invoke({ kind: 'messages', messages: messages.splice(0) })
      }
      // Only a live dispatch can publish shutdown state. Aborts still tear the box down directly.
      let ending: Promise<void> | undefined
      const shutdown = async () => {
        try {
          if (!closed && !signal.aborted && channel.entries.some(e => e.events.includes('session_shutdown'))) {
            await invoke({ kind: 'shutdown' })
          }
        } finally { await close() }
      }
      return { tools, close: () => ending ??= shutdown(), beforeAgentStart, onEvent, afterPrompt }
    } catch (error) {
      await close()
      throw error
    }
  }
  function toggle() {
    const value = !readFast()
    if (scope.kind !== 'draft') db.prepare(`UPDATE ${table} SET codexFast=? WHERE id=?`).run(Number(value), scope.id)
    return value
  }
  return { open, openTools, verify: prefs.verify, fast, readFast, toggle }
}

type CommandSession = {
  channel: Channel
  version: string
  history: string[]
  path: string[]
  taskId?: number
  runId?: string
  offset: number | null
}
const commandSessions = new WeakMap<DatabaseSync, Map<string, CommandSession>>()

export function mountExtensionHost(app: Express, db: DatabaseSync, dir: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS extension_state (
    scope TEXT PRIMARY KEY, entries TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT '{}'
  ) STRICT`)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('extension_state') WHERE name='flags'").get()) {
    db.exec("ALTER TABLE extension_state ADD COLUMN flags TEXT NOT NULL DEFAULT '{}'")
  }
  mountDialogs(app, db)
  const sessions = new Map<string, CommandSession>()
  commandSessions.set(db, sessions)
  const pending = new Map<string, Promise<unknown>>()
  let generation = new AbortController()
  async function reset() {
    generation.abort(Error('插件配置已改变'))
    generation = new AbortController()
    const closing: Promise<unknown>[] = [Promise.allSettled(pending.values())]
    for (const [key, s] of sessions) {
      sessions.delete(key)
      closing.push(s.channel.close())
    }
    await Promise.all(closing)
  }
  async function run(signal: AbortSignal, key: string, scope: Scope, agentId: number | null, presetId: string | undefined, action: Action,
    dialogs: Dialogs | undefined, editorText: string, taskId?: number, branch?: ReturnType<typeof mailBranch>) {
    signal.throwIfAborted()
    const row = agentId && db.prepare('SELECT * FROM active_agents WHERE id=?').get(agentId)
    const target = row ? performer(db, row as unknown as Agent, presetId) : undefined
    const provider = target?.provider ?? 'openai-codex'
    const host = extensionHost(db, dir, { provider, options: target?.choice?.options }, scope)
    const version = JSON.stringify([extensionCatalog(dir), agentId, provider, target?.model, target?.choice, host.fast, taskId])
    const interactive = action.kind !== 'catalog' && action.kind !== 'flag'
    let active = dialogs && sessions.get(key)
    const runId = active?.version === version ? active.runId : undefined
    const messages = interactive ? commandHistory(db, dir, taskId, agentId, branch, runId) : []
    const history = messages.map(m => m.id)
    const path = branch ? branch.map(m => String(m.id)) : runId && messages.length ? [runId] : []
    if (active && (active.version !== version || active.history.some((id, i) => history[i] !== id) ||
        active.path.some((id, i) => path[i] !== id))) {
      sessions.delete(key)
      await active.channel.close()
      active = undefined
    }
    if (active) await host.verify()
    const channel = active?.channel ?? await host.open(signal)
    let retained = false
    try {
      signal.throwIfAborted()
      const controls = extensionControls(db, key, channel?.entries ?? [])
      const commands = (channel?.commands ?? []).filter(c => !host.fast || (c.name !== 'codex-ultrafast' && !(action.kind === 'catalog' && c.name === 'codex-fast')))
        .map(({ name, description }) => ({ name, description }))
      let codexFast = host.fast ? host.readFast() : undefined
      if (action.kind === 'flag') controls.change(action.change)
      const { flags, values } = controls.apply()
      const result = { commands, codexFast, switches: controls.switches, shortcuts: controls.shortcuts, flags }
      if (action.kind === 'command' && !commands.some(c => c.name === action.name)) throw Error('找不到该插件命令，请使用列表中的 /命令')
      const which = action.kind === 'shortcut' ? controls.shortcut(action.id) : undefined
      if (!channel || !interactive) return { ...result, status: extensionState(db, key).extensionStatus ?? [], notices: [] }
      const entries = visible(stored(db, key), path)
      const rebuild = active?.offset === null || (!!active?.offset && active.path.length !== path.length)
      const previous = messages.slice(rebuild ? 0 : active?.history.length ?? 0).flatMap<object>(({ entry }) => {
        if (entry.type === 'custom') return entry.customType.startsWith('switchboard.') ? [] : [{ customType: entry.customType, data: entry.data }]
        const message = observed(entry.message)
        return message ? [{ type: 'message', message }] : []
      })
      const shutdown = async () => {
        const end = await channel.invoke({ kind: 'shutdown' })
        return [...end.notices.map(plain), ...end.issues.map(e => plain(`${e.event} · ${e.error}`))]
      }
      const reply = await channel.invoke({ ...action, ...which, editorText, flags: values, rebuild,
        model: target && { provider, id: target.model }, history: [...previous, ...entries.slice(rebuild ? 0 : active?.offset ?? 0)] }, undefined, dialogs)
        .catch(async error => {
          if (signal.aborted || action.kind !== 'command' || !channel.entries.some(e => e.events.includes('session_shutdown'))) throw error
          // Report cleanup alongside the command error without committing a failed command's state.
          const notices = await shutdown()
          if (!notices.length) throw error
          throw Error([error.message, ...notices].join('\n'), { cause: error })
        })
      signal.throwIfAborted()
      if (host.fast && action.kind === 'command' && action.name === 'codex-fast') codexFast = host.toggle()
      const { output, offset } = record(db, key, channel, reply, entries.length, path)
      if (dialogs) {
        // A shortcut may finish while the same panel is awaiting a Run's answer.
        if (active) Object.assign(active, { history, offset, path })
        else sessions.set(key, { channel, version, history, offset, taskId, runId, path })
        retained = true
      } else output.notices.push(...await shutdown())
      return { ...result, ...output, codexFast }
    } finally {
      if (!retained && channel) {
        if (active) sessions.delete(key)
        await channel.close()
      }
    }
  }
  app.post('/api/:area/:id/extensions', async (req, res, next) => {
    const id = Number(req.params.id)
    const { presetId, draftId, codexFast } = req.body ?? {}
    const action = parseAction(req.body ?? {})
    let scope: Scope
    let agentId: number | null
    let branch: ReturnType<typeof mailBranch> | undefined
    let preset = presetId
    switch (req.params.area) {
      case 'tasks': {
        scope = taskScope(db, id)
        const owner = db.prepare("SELECT agentId,presetId FROM team_changes WHERE taskId=? AND kind='transfer' ORDER BY id DESC LIMIT 1").get(id)
        const target = owner?.agentId ? owner : db.prepare('SELECT agentId,presetId FROM tasks WHERE id=?').get(id)!
        agentId = target.agentId as number | null
        preset = target.presetId
        break
      }
      case 'mail': {
        branch = mailBranch(db, id)
        agentId = Number(branch[0].agentId)
        scope = { kind: 'mail', id: Number(branch[0].id) }
        break
      }
      case 'agents':
        if (!db.prepare('SELECT 1 FROM active_agents WHERE id=?').get(id)) throw Error('找不到收件人')
        agentId = id
        scope = { kind: 'draft', id: action.kind === 'catalog' && !draftId ? '' : draftKey(id, draftId), fast: codexFast === true }
        break
      default: return next()
    }
    const key = `${scope.kind}:${scope.id}`
    const { signal } = generation
    const dialogs = req.body?.interactive === true && action.kind !== 'catalog' && action.kind !== 'flag' ? extensionDialogs(db, undefined, signal) : undefined
    const text = typeof req.body?.editorText === 'string' ? req.body.editorText : ''
    const result = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(() =>
      run(signal, key, scope, agentId, preset, action, dialogs, text, req.params.area === 'tasks' ? id : undefined, branch))
      .finally(() => {
        if (pending.get(key) === result) pending.delete(key)
      })
    pending.set(key, result)
    res.json(await (dialogs ? dialogs.start(result) : result))
  })
  return { active: () => pending.size, close: reset }
}
