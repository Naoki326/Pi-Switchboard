import type { DatabaseSync } from 'node:sqlite'
import { stripVTControlCharacters as plain } from 'node:util'
import type { Express } from 'express'
import type { AgentSession, InlineExtension, ModelRuntime, ToolDefinition } from '@earendil-works/pi-coding-agent'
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
type Entry = { customType: string; data?: unknown }
type Channel = Awaited<ReturnType<typeof openExtensions>>
type Reply = Awaited<ReturnType<Channel['invoke']>>
type Target = { provider: string; model?: string; options?: Options }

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

function record(db: DatabaseSync, key: string, channel: Channel, reply: Reply, seen: number) {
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
  const offset = reply.added.length && entries.length !== seen ? null : seen + reply.added.length
  for (const { customType, data } of reply.added) entries.push({ customType, data })
  const changes = JSON.stringify(status)
  db.prepare(`INSERT INTO extension_state(scope,entries,status) VALUES (?,?,json_patch('{}',?))
    ON CONFLICT(scope) DO UPDATE SET entries=excluded.entries, status=json_patch(status,?)`)
    .run(key, JSON.stringify(entries), changes, changes)
  return { offset, output: { notices, status: Object.values(status).filter(Boolean), editorText: reply.editorText } }
}

export function extensionHost(db: DatabaseSync, dir: string, target: Target, scope: Scope) {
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
    return openExtensions(owners, signal)
  }
  async function openTools(signal: AbortSignal, existing: string[] = []) {
    const channel = await open(signal, true)
    if (!channel) return { tools: [], close: async () => {} }
    const controls = extensionControls(db, key, channel.entries)
    let closed = false
    let offset: number | null = 0
    let pending = Promise.resolve()
    const close = async () => {
      closed = true
      await channel.close()
    }
    const invoke = async (action: object, update?: Parameters<Channel['invoke']>[1]) => {
      signal.throwIfAborted()
      if (closed) throw Error('插件已停止')
      const entries = stored(db, key)
      const reply = await channel.invoke({ ...action, rebuild: offset === null, history: entries.slice(offset ?? 0), flags: controls.apply().values,
        model: target.model && { provider: target.provider, id: target.model } }, update)
      signal.throwIfAborted()
      if (closed) throw Error('插件已停止')
      offset = record(db, key, channel, reply, entries.length).offset
      return reply.tool
    }
    try {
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
      return { tools, close }
    } catch (error) {
      await close()
      throw error
    }
  }
  let live: Awaited<ReturnType<typeof openTools>> | undefined
  let names: string[] = []
  async function options(_models: ModelRuntime, cwd: string, prompt: string, tools: ToolDefinition[], ...observers: InlineExtension[]) {
    if (prefs.hasExtensions) observers.push({ name: 'switchboard-plugins', factory: pi => {
      pi.on('session_start', () => {
        for (const tool of live?.tools ?? []) pi.registerTool(tool)
      })
    } })
    const options = await prefs.options(cwd, prompt, tools, observers)
    names = options.customTools.map(t => t.name)
    return options
  }
  async function bind(session: AgentSession, signal?: AbortSignal) {
    if (!prefs.hasExtensions && !fast) return
    live = await openTools(signal ?? new AbortController().signal, names)
    const manager = session.sessionManager
    const entries = stored(db, key)
    const last = manager.getBranch().findLast(e => e.type === 'custom' && e.customType === 'switchboard.extensions')
    const offset = last?.type === 'custom' ? Number(last.data) : 0
    for (const entry of entries.slice(offset)) manager.appendCustomEntry(entry.customType, entry.data)
    if (offset < entries.length) manager.appendCustomEntry('switchboard.extensions', entries.length)
    await session.bindExtensions({ mode: 'rpc' })
  }
  async function close(session: AgentSession) {
    try { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }) }
    finally { session.dispose(); await live?.close() }
  }
  function toggle() {
    const value = !readFast()
    if (scope.kind !== 'draft') db.prepare(`UPDATE ${table} SET codexFast=? WHERE id=?`).run(Number(value), scope.id)
    return value
  }
  return { options, bind, close, open, openTools, verify: prefs.verify, fast, readFast, toggle }
}

type CommandSession = {
  channel: Channel
  version: string
  history: string[]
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
    const version = JSON.stringify([extensionCatalog(dir), agentId, provider, target?.model, target?.choice, host.fast])
    const interactive = action.kind !== 'catalog' && action.kind !== 'flag'
    const messages = interactive ? commandHistory(db, dir, taskId, agentId, branch) : []
    const history = messages.map(m => m.id)
    let active = dialogs && sessions.get(key)
    if (active && (active.version !== version || active.history.some((id, i) => history[i] !== id))) {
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
      const entries = stored(db, key)
      const rebuild = active?.offset === null
      const previous = messages.slice(rebuild ? 0 : active?.history.length ?? 0).map(m => m.entry).filter(e => e.type === 'message'
        ? !['branchSummary', 'compactionSummary'].includes(e.message.role) : !e.customType.startsWith('switchboard.'))
      const reply = await channel.invoke({ ...action, ...which, editorText, flags: values, rebuild,
        model: target && { provider, id: target.model }, history: [...previous, ...entries.slice(active?.offset ?? 0)] }, undefined, dialogs)
      signal.throwIfAborted()
      if (host.fast && action.kind === 'command' && action.name === 'codex-fast') codexFast = host.toggle()
      const { output, offset } = record(db, key, channel, reply, entries.length)
      if (dialogs) {
        sessions.set(key, { channel, version, history, offset })
        retained = true
      } else {
        const end = await channel.invoke({ kind: 'shutdown' })
        output.notices.push(...end.notices.map(plain), ...end.issues.map(e => plain(`${e.event} · ${e.error}`)))
      }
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
