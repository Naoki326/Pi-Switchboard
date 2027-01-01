import { createInterface } from 'node:readline'
import { ExtensionRunner, initTheme, SessionManager } from '@earendil-works/pi-coding-agent'
import { extensionTerminal } from './extension-terminal.ts'

const sdk = import.meta.resolve('@earendil-works/pi-coding-agent')
const { loadExtensions } = await import(new URL('./core/extensions/loader.js', sdk).href)
const write = process.stdout.write.bind(process.stdout)
process.stdout.write = process.stderr.write.bind(process.stderr)
const send = frame => write(JSON.stringify(frame) + '\n')

async function load(paths) {
  const { extensions, errors, runtime } = await loadExtensions(paths, process.cwd())
  const registration = ({ name, description }) => ({ name, description })
  const entries = paths.map(path => {
    const ext = extensions.find(e => e.resolvedPath === path)
    if (!ext) return { error: errors.find(e => e.path === path)?.error ?? 'missing' }
    return {
      tools: Array.from(ext.tools.values(), ({ definition: tool }) => ({
        name: tool.name, label: tool.label ?? tool.name, description: tool.description ?? '',
        exposure: tool.exposure ?? 'direct', parameters: tool.parameters,
      })),
      events: [...ext.handlers.keys()],
      flags: Array.from(ext.flags.values(), flag => ({ ...registration(flag),
        enabled: flag.type === 'boolean' ? flag.default === true : undefined })),
      shortcuts: Array.from(ext.shortcuts.values(), ({ shortcut, description }) => ({ name: shortcut, description })),
    }
  })
  const manager = SessionManager.inMemory(process.cwd())
  let model
  let active
  let started = false
  const status = new Map()
  const notices = []
  const deny = () => {
    if (active?.kind === 'start' || active?.kind === 'tool') throw Error('插件注册表未接入受管出口，不能直接调用模型')
    throw Error('插件命令不能在此启动模型对话')
  }
  const registry = {
    find: (provider, id) => model?.provider === provider && model.id === id ? model : undefined,
    getAll: () => model ? [model] : [], getAvailable: () => [],
    getApiKeyForProvider: async () => undefined, getProviderAuth: async () => undefined,
    getApiKeyAndHeaders: async () => ({ ok: false }), getProvider: () => undefined,
    complete: deny, stream: deny, streamSimple: deny, classify: deny, generateImages: deny,
  }
  const runner = new ExtensionRunner(extensions, runtime, process.cwd(), manager, registry)
  const commands = runner.getRegisteredCommands().map(({ invocationName, description }) => ({ name: invocationName, description }))
  const setStatus = (name, value) => status.set(name, value || null)
  const notify = text => notices.push(text)
  const unsupported = () => { throw Error('插件隔离环境不支持此操作') }
  function provider(name, config) {
    if (config?.streamSimple && !config.api) throw Error(`扩展提供方 ${name} 的 streamSimple 缺少 api，无法接入受管模型出口`)
    throw Error(`扩展提供方 ${name} 未接入受管模型出口`)
  }
  const issues = []
  runner.onError(({ extensionPath, event, error }) => issues.push({ index: paths.indexOf(extensionPath), event, error }))
  runner.bindCore({
    appendEntry: (type, data) => manager.appendCustomEntry(type, data),
    sendUserMessage: deny, sendMessage(message, options) {
      if (options?.triggerTurn) deny()
      if (typeof message.content === 'string') notify(message.content)
    },
    getCommands: () => commands, getSessionName: () => manager.getSessionName(),
    getActiveTools: () => runner.getAllRegisteredTools().map(t => t.definition.name),
    getAllTools: () => runner.getAllRegisteredTools().map(t => t.definition),
    getThinkingLevel: () => 'off', setModel: deny, setThinkingLevel: deny,
    refreshTools: unsupported, appendUsage: unsupported, setSessionName: unsupported,
    setLabel: unsupported, getSettings: unsupported, setActiveTools: unsupported,
  }, {
    getModel: () => model, getScopedModels: () => [], isIdle: () => true, isProjectTrusted: () => false,
    getSignal: () => undefined, abort: unsupported, hasPendingMessages: () => false, shutdown: unsupported,
    getContextUsage: () => undefined, getSystemPrompt: () => '',
    compact: options => options?.onError ? options.onError(Error('插件命令不能在此启动模型对话')) : deny(),
  }, {
    registerProvider: provider, registerNativeProvider: p => provider(p.id), unregisterProvider: unsupported,
    registerVirtualModel({ provider, id }) {
      if (!provider?.trim() || !id?.trim()) throw Error('Virtual model provider and id must not be empty.')
      unsupported()
    },
    unregisterVirtualModel: unsupported,
  })
  runner.bindCommandContext({ waitForIdle: async () => {}, newSession: unsupported, fork: unsupported,
    navigateTree: unsupported, switchSession: unsupported, reload: unsupported })
  initTheme('dark')
  const ui = runner.getUIContext()
  const screens = new Map()
  const prompts = new Map()
  function interactive() {
    if (!active?.interactive) throw Error('此命令需要交互式终端，请打开网页插件面板')
    return active.id
  }
  let refresh
  function redraw() {
    const id = interactive()
    if (!refresh) refresh = setImmediate(() => {
      refresh = undefined
      if (active?.id === id) send({ id, ui: { kind: 'screens', screens: Array.from(screens, ([key, screen]) => ({ key, lines: screen.lines() })) } })
    })
  }
  const terminal = extensionTerminal(ui.theme, screen => {
    const key = crypto.randomUUID()
    screens.set(key, screen)
    redraw()
    return () => { screens.delete(key); if (active?.interactive) redraw() }
  }, setStatus, { getExtensionStatuses: () => new Map(status), getAvailableProviderCount: () => 0 })
  function ask(kind, title, value, options) {
    const id = interactive()
    const key = crypto.randomUUID()
    return new Promise(resolve => {
      prompts.set(key, resolve)
      send({ id, ui: { kind, key, title, value, timeout: options?.timeout } })
    })
  }
  function answer(frame) {
    if (active?.id !== frame.id) return
    const { key, input, columns, rows, cancel, value } = frame.reply
    const screen = screens.get(key)
    if (screen) {
      if (cancel) screen.cancel()
      else screen.input(input, columns, rows)
      redraw()
    } else {
      prompts.get(key)?.(value)
      prompts.delete(key)
    }
  }
  runner.setUIContext({ ...ui, ...terminal.ui, setStatus, notify,
    input: (...args) => ask('input', ...args), editor: (...args) => ask('editor', ...args),
    select: (...args) => ask('select', ...args), confirm: (...args) => ask('confirm', ...args) }, 'rpc')
  async function run(frame) {
    active = frame
    let tool
    model = frame.model
    notices.length = 0
    terminal.begin(frame.editorText ?? '')
    for (const [name, value] of Object.entries(frame.flags ?? {})) runner.setFlagValue(name, value)
    const oldLeafId = manager.getLeafId()
    if (frame.rebuild) manager.newSession()
    for (const entry of frame.history ?? []) {
      if (entry.type === 'message') manager.appendMessage(entry.message)
      else manager.appendCustomEntry(entry.customType, entry.data)
    }
    const before = manager.getEntries().length
    if (frame.kind === 'shutdown') {
      if (started) await runner.emit({ type: 'session_shutdown', reason: 'quit' })
      terminal.dispose()
    } else {
      if (!started) {
        started = true
        await runner.emit({ type: 'session_start', reason: 'startup' })
      } else if (oldLeafId !== manager.getLeafId()) {
        await runner.emit({ type: 'session_tree', oldLeafId, newLeafId: manager.getLeafId() })
      }
      if (frame.kind === 'before_agent_start') {
        // Observe a copy only. Never return prompt overrides or injected messages.
        await runner.emitBeforeAgentStart({ messageType: 'user', prompt: frame.text }, { cwd: '.', forceSystemPrompt: '', selectedTools: [] })
      } else if (frame.kind === 'messages') {
        for (const message of frame.messages) {
          manager.appendMessage(message)
          await runner.emit({ type: 'message_end', message })
        }
      } else if (frame.kind === 'tool') {
        const definition = runner.getToolDefinition(frame.name)
        if (!definition) throw Error('找不到该插件工具')
        const signal = new AbortController().signal
        const update = value => send({ id: frame.id, update: { details: null, ...value } })
        const result = await definition.execute(frame.call, frame.params, signal, update, runner.createToolContext(frame.call, signal))
        tool = { ...result, details: result.details ?? null }
      } else if (frame.kind === 'command') {
        const command = runner.getCommand(frame.name)
        if (!command) throw Error('找不到该插件命令')
        await command.handler(frame.args, runner.createCommandContext())
      } else if (frame.kind === 'shortcut') {
        const extension = extensions.find(e => e.resolvedPath === paths[frame.index])
        const shortcut = extension?.shortcuts.get(frame.name)
        if (!shortcut) throw Error('找不到该插件快捷操作')
        await shortcut.handler(runner.createContext())
      }
    }
    const added = manager.getEntries().slice(before).filter(e => e.type === 'custom').map(({ customType, data }) => ({ customType, data }))
    active = undefined
    return { notices, status: Object.fromEntries(status), issues: issues.splice(0), added, tool, editorText: terminal.editorText() }
  }
  return { manifest: { entries, commands, issues: [...issues] }, run, answer }
}

let plugin
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line)
  const { id } = frame
  try {
    if (!plugin) {
      plugin = await load(frame.paths)
      send({ id, result: plugin.manifest })
    } else if (frame.reply) plugin.answer(frame)
    else void plugin.run(frame).then(result => send({ id, result })).catch(error => send({ id, error: String(error.message) }))
  } catch (error) { send({ id, error: plugin ? String(error.message) : '扩展加载失败' }) }
}
