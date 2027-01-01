import { basename } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { stripVTControlCharacters as plain } from 'node:util'
import type { Express } from 'express'
import { createAgentSession, initTheme, type ModelRuntime, SessionManager, type AgentSession, type InlineExtension, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { extensionCatalog, sessionPreferences } from './capabilities.ts'
import { extensionDialogs, mountDialogs } from './extension-dialogs.ts'
import { extensionTerminal } from './extension-terminal.ts'
import { appendHistory, commandHistory, mailBranch } from './extension-history.ts'
import { commandModels, registerModels } from './extensions.ts'
import { extensionControls, extensionState, type FlagChange } from './extension-controls.ts'
import { codexFastPath, codexFastProviders, fastSwitch, rootTask } from './codex-fast.ts'
import type { Options } from './choices.ts'
import type { Agent } from './model.ts'
import { performer } from './profiles.ts'

type Scope = { kind: 'task' | 'mail'; id: number } | { kind: 'draft'; id: string; fast: boolean }
type Dialogs = ReturnType<typeof extensionDialogs>
type Entry = { customType: string; data?: unknown }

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
    active.host.move({ kind: 'mail', id: mailId })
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

export function extensionHost(db: DatabaseSync, dir: string, target: { provider: string; options?: Options }, scope: Scope, local = false) {
  const prefs = sessionPreferences(dir, target.options)
  const path = codexFastProviders.includes(target.provider) ? codexFastPath() : undefined
  if (!local && scope.kind === 'task' && (path || prefs.hasExtensions)) scope = taskScope(db, scope.id)
  let key = `${scope.kind}:${scope.id}`
  const table = scope.kind === 'task' ? 'tasks' : 'mail'
  const readFast = () => scope.kind === 'draft' ? scope.fast : !!db.prepare(`SELECT codexFast FROM ${table} WHERE id=?`).get(scope.id)?.codexFast
  let fast = path ? fastSwitch(path, readFast) : undefined
  const notices: string[] = []
  const status: Record<string, string> = Object.create(null)
  let changes: Record<string, string | null> = Object.create(null)
  let names: Map<string, string>
  let closed = false
  let entries: Entry[] = []

  let controls: ReturnType<typeof extensionControls>
  let dialogs: Dialogs | undefined
  let terminal: ReturnType<typeof extensionTerminal> | undefined
  function move(next: Scope) {
    scope = next
    key = `${scope.kind}:${scope.id}`
  }
  function report(path: string, event: string, error: string) {
    const source = names.get(path) ?? basename(path)
    const message = `${source} · ${event} · ${plain(error)}`
    saveStatus(`error:${source}:${event}`, message)
    if (local) notices.push(message)
  }
  async function options(models: ModelRuntime, cwd: string, prompt: string, tools: ToolDefinition[], ...observers: InlineExtension[]) {
    const live = !local && (fast || prefs.hasExtensions)
    if (live) observers.push({ name: 'switchboard-flags', factory: pi => {
      pi.on('before_provider_request', async () => {
        controls.apply()
        await fast?.sync()
      })
    } })
    const options = await prefs.options(cwd, prompt, tools, observers, path)
    names = options.resourceLoader.extensionNames
    const loaded = options.resourceLoader.getExtensions()
    if (live) {
      // Pi loads inline observers last. Refresh flags before any plugin reads the next payload.
      const index = loaded.extensions.findIndex(e => e.path === '<inline:switchboard-flags>')
      loaded.extensions.unshift(...loaded.extensions.splice(index, 1))
    }
    registerModels(loaded.runtime, models, report)
    controls = extensionControls(db, () => key, loaded, names)
    controls.apply()
    const issue = fast?.configure(loaded)
    if (issue) {
      if (readFast()) throw Error(issue)
      fast = undefined
      if (local) notices.push(issue)
      saveStatus('error:fast', issue)
    } else if (fast && !local) saveStatus('error:fast')
    return options
  }
  function saveStatus(name: string, text?: string) {
    if ((closed && !name.startsWith('error:')) || (fast && name === 'fast-priority')) return
    if (text) status[name] = plain(text)
    else delete status[name]
    if (local) changes[name] = status[name] ?? null
    else if (!text) db.prepare('UPDATE extension_state SET status=json_patch(status,?) WHERE scope=?').run(JSON.stringify({ [name]: null }), key)
    else db.prepare(`INSERT INTO extension_state(scope,status) VALUES (?,?)
      ON CONFLICT(scope) DO UPDATE SET status=json_patch(status,excluded.status)`).run(key, JSON.stringify({ [name]: status[name] }))
  }
  async function bind(session: AgentSession, signal?: AbortSignal, interaction?: Dialogs, editorText = '') {
    if (!local && !fast && !prefs.hasExtensions) return
    fast?.bind(session)
    const runner = session.extensionRunner
    const manager = session.sessionManager
    const stored = db.prepare('SELECT entries FROM extension_state WHERE scope=?').get(key)
    if (stored) {
      entries = JSON.parse(String(stored.entries))
      const last = manager.getEntries().findLast(e => e.type === 'custom' && e.customType === 'switchboard.extensions')
      const offset = last?.type === 'custom' ? Number(last.data) : 0
      for (const entry of entries.slice(offset)) manager.appendCustomEntry(entry.customType, entry.data)
      if (!local && offset < entries.length) manager.appendCustomEntry('switchboard.extensions', entries.length)
    }
    if (local) {
      const { runtime } = session.resourceLoader.getExtensions()
      const message = '插件命令不能在此启动模型对话'
      const noTurn = () => { throw Error(message) }
      const registry = runner.getModelRegistry()
      registry.getApiKeyForProvider = async () => undefined
      registry.getApiKeyAndHeaders = async () => ({ ok: false, error: message })
      registry.getProviderAuth = async () => undefined
      registry.getProvider = () => undefined
      registry.getRegisteredNativeProvider = () => undefined
      registry.getRegisteredProviderConfig = () => undefined
      registry.stream = noTurn
      registry.streamSimple = noTurn
      registry.complete = noTurn
      registry.classify = noTurn
      registry.generateImages = noTurn
      session.compact = async () => noTurn()
      runtime.sendUserMessage = noTurn
      runtime.sendMessage = (message, options) => {
        if (options?.triggerTurn) noTurn()
        if (typeof message.content === 'string') notices.push(plain(message.content))
      }
    }
    dialogs = local ? interaction : extensionDialogs(db, scope.kind === 'task' ? '工作 #' + scope.id : '私聊 #' + scope.id, signal)
    const channel = () => {
      if (!dialogs) throw Error('此命令需要交互式终端，请打开网页插件面板')
      return dialogs
    }
    const ui = runner.getUIContext()
    terminal = extensionTerminal(ui.theme, screen => channel().show(screen), saveStatus, {
      getExtensionStatuses: () => new Map(Object.entries(status)),
      getAvailableProviderCount: () => new Set(session.modelRuntime.getAvailableSnapshot().map(model => model.provider)).size,
    })
    terminal.begin(editorText)
    await session.bindExtensions({
      mode: 'rpc',
      uiContext: {
        ...ui, ...terminal.ui,
        setStatus: saveStatus,
        notify(text, type) {
          if (local) notices.push(plain(text))
          else saveStatus('notice:' + type, text)
        },
        select: (...args) => channel().ui.select!(...args),
        input: (...args) => channel().ui.input!(...args),
        editor: (...args) => channel().ui.editor!(...args),
        confirm: (...args) => channel().ui.confirm!(...args),
      },
      onError: e => report(e.extensionPath, e.event, e.error),
    })
  }
  async function resume(session: AgentSession, next: Scope, interaction: Dialogs, editorText: string) {
    move(next)
    notices.length = 0
    const current = db.prepare('SELECT entries FROM extension_state WHERE scope=?').get(key)
    if (current) {
      const stored: Entry[] = JSON.parse(String(current.entries))
      for (const entry of stored.slice(entries.length)) session.sessionManager.appendCustomEntry(entry.customType, entry.data)
      entries = stored
    }
    dialogs = interaction
    terminal!.begin(editorText)
    controls.apply()
    await fast?.sync()
    session.refreshContext()
  }
  async function close(session: AgentSession) {
    closed = true
    if (!local) dialogs?.stop()
    dialogs = undefined
    try { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }) }
    finally { terminal?.dispose(); session.dispose() }
  }
  async function invoke(session: AgentSession, action: Action) {
    const runner = session.extensionRunner
    const commands = runner.getRegisteredCommands().filter(c => !fast || (c.name !== 'codex-ultrafast' && !(action.kind === 'catalog' && c.name === 'codex-fast')))
      .map(c => ({ name: c.invocationName, description: c.description }))
    let codexFast = fast ? readFast() : undefined
    if (action.kind === 'flag') controls.change(action.change)
    if (action.kind === 'command' || action.kind === 'shortcut') {
      if (fast && action.kind === 'command' && action.name === 'codex-fast') {
        codexFast = await fast.toggle()
        if (scope.kind !== 'draft') db.prepare(`UPDATE ${table} SET codexFast=? WHERE id=?`).run(Number(codexFast), scope.id)
      } else {
        const manager = session.sessionManager
        changes = Object.create(null)
        const before = manager.getEntries().length
        if (action.kind === 'shortcut') await controls.shortcut(action.id)(runner.createContext())
        else {
          const command = runner.getCommand(action.name)
          if (!command || !commands.some(c => c.name === action.name)) throw Error('找不到该插件命令，请使用列表中的 /命令')
          await command.handler(action.args, runner.createCommandContext())
        }
        for (const entry of manager.getEntries().slice(before)) {
          if (entry.type === 'custom') entries.push({ customType: entry.customType, data: entry.data })
        }
        db.prepare(`INSERT INTO extension_state(scope,entries,status) VALUES (?,?,?)
          ON CONFLICT(scope) DO UPDATE SET entries=excluded.entries, status=json_patch(status,?)`)
          .run(key, JSON.stringify(entries), JSON.stringify(status), JSON.stringify(changes))
      }
    }
    const flags = controls.apply()
    const current = action.kind === 'catalog' || action.kind === 'flag' ? extensionState(db, key).extensionStatus ?? [] : Object.values(status)
    return { commands, status: current, notices: local && !dialogs ? notices : [...notices], editorText: terminal?.editorText(), codexFast, switches: controls.switches, shortcuts: controls.shortcuts, flags }
  }
  return { options, bind, close, invoke, resume, move, verify: prefs.verify }
}

type CommandSession = {
  host: ReturnType<typeof extensionHost>
  session: AgentSession
  version: string
  generation: number
  history: string[]
  close: () => Promise<void>
}
const commandSessions = new WeakMap<DatabaseSync, Map<string, CommandSession>>()

export function mountExtensionHost(app: Express, db: DatabaseSync, dir: string) {
  initTheme('dark')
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
  let generation = 0
  async function reset() {
    generation++
    const closing = []
    for (const [key, s] of sessions) {
      if (pending.has(key)) continue
      sessions.delete(key)
      closing.push(s.close())
    }
    await Promise.all(closing)
  }
  async function run(key: string, scope: Scope, agentId: number | null, presetId: string | undefined, action: Action,
    dialogs: Dialogs | undefined, editorText: string, taskId?: number, branch?: ReturnType<typeof mailBranch>) {
    const started = generation
    const row = agentId && db.prepare('SELECT * FROM active_agents WHERE id=?').get(agentId)
    const target = row ? performer(db, row as unknown as Agent, presetId) : undefined
    const provider = target?.provider ?? 'openai-codex'
    const version = JSON.stringify([generation, extensionCatalog(dir), agentId, provider, target?.model, target?.choice, codexFastPath()])
    const interactive = action.kind !== 'catalog' && action.kind !== 'flag'
    const messages = interactive ? commandHistory(db, dir, taskId, agentId, branch) : []
    const history = messages.map(m => m.id)
    const active = sessions.get(key)
    if (active && dialogs && (active.version !== version || active.history.some((id, i) => history[i] !== id))) {
      sessions.delete(key)
      await active.close()
    } else if (active && dialogs) {
      await active.host.verify()
      const oldLeafId = active.session.sessionManager.getLeafId()
      appendHistory(active.session.sessionManager, messages, active.history.length)
      active.history = history
      await active.host.resume(active.session, scope, dialogs, editorText)
      const newLeafId = active.session.sessionManager.getLeafId()
      if (oldLeafId !== newLeafId) await active.session.extensionRunner.emit({ type: 'session_tree', oldLeafId, newLeafId })
      return active.host.invoke(active.session, action)
    }
    const host = extensionHost(db, dir, { provider, options: target?.choice?.options }, scope, true)
    const modelRuntime = await commandModels()
    let session: AgentSession | undefined
    const close = async () => {
      try {
        if (session && interactive) await host.close(session)
        else session?.dispose()
      } finally { await modelRuntime.dispose() }
    }
    let retained = false
    try {
      const options = await host.options(modelRuntime, dir, '', [])
      const model = target && modelRuntime.getModel(provider, target.model)
      const manager = SessionManager.inMemory(dir)
      appendHistory(manager, messages, 0)
      session = (await createAgentSession({ ...options, modelRuntime, model, sessionManager: manager })).session
      if (interactive) await host.bind(session, undefined, dialogs, editorText)
      if (dialogs) {
        sessions.set(key, { host, session, version, generation: started, history, close })
        retained = true
      }
      return await host.invoke(session, action)
    } finally { if (!retained) await close() }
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
    const dialogs = req.body?.interactive === true && action.kind !== 'catalog' && action.kind !== 'flag' ? extensionDialogs(db) : undefined
    const text = typeof req.body?.editorText === 'string' ? req.body.editorText : ''
    const result = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(() =>
      run(key, scope, agentId, preset, action, dialogs, text, req.params.area === 'tasks' ? id : undefined, branch))
      .finally(async () => {
        if (pending.get(key) !== result) return
        pending.delete(key)
        const session = sessions.get(key)
        if (session && session.generation !== generation) {
          sessions.delete(key)
          await session.close()
        }
      })
    pending.set(key, result)
    res.json(await (dialogs ? dialogs.start(result) : result))
  })
  return {
    active: () => pending.size,
    close: reset,
  }
}
