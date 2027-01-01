import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineTool, getAgentDir, loadSkillsFromDir, parseFrontmatter, SettingsManager, VERSION, type InlineExtension, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { validateMcpServerConfig } from '@earendil-works/pi-mcp'
import { discard, extensionPaths, inspectExtension, install, loadResources, localExtensions, switches, toolSelection, type InstalledExtension } from './extensions.ts'
import type { Options } from './choices.ts'
import { listMethods, registeredMethodNames } from './method-catalog.ts'
import { networkView, parseNetwork, testNetwork, type NetworkView } from './network.ts'
import { piMcpTools } from './pi-tools.ts'
import { controlName, readOnlyCommands } from './control-mcp.ts'
import type { Express } from 'express'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'

const text = Type.String({ pattern: '\\S' })
export const thinkingLevel = Type.Enum(['auto', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const settingsSchema = Type.Object({
  defaultModel: Type.Union([Type.Null(), Type.Object({ provider: text, model: text })]),
  thinking: thinkingLevel,
  instructions: Type.String(), retry: Type.Boolean(), compaction: Type.Boolean(),
}, { additionalProperties: false })
export type PiSettings = Static<typeof settingsSchema>
export type Skill = {
  name: string; description: string; markdown: string; enabled: boolean
  source: '本机 Pi' | '文件' | '工作台'; version: string
}
export type Service = { name: string; transport: 'http' | 'stdio' | 'builtin'; enabled: boolean; readOnly: string[] }
type Profile = { settings: PiSettings; skills: Skill[]; disabled: string[]; extensions: InstalledExtension[] }
export type Capabilities = Profile & { network: NetworkView; services: Service[]; revision: string; piVersion: string }
export type DiscoveredService = Awaited<ReturnType<ReturnType<typeof piMcpTools>['inspect']>>

const defaults: PiSettings = { defaultModel: null, thinking: 'auto', instructions: '', retry: false, compaction: true }
const profile = 'capabilities.json'
const mcp = 'mcp.json'
const networkFile = 'network.json'

export function networkConfig(dir: string) {
  return existsSync(join(dir, networkFile)) ? parseNetwork(read(dir, networkFile)) : { mode: 'system' as const }
}

// Isolated Pi only targets HTTP loopback models. Pin the host's route before handing off the session.
export function piLoopbackNetwork(dir: string) {
  const config = networkConfig(dir)
  if (config.mode === 'direct') return config
  const { HTTP_PROXY, http_proxy, HTTPS_PROXY, https_proxy, NO_PROXY, no_proxy } = process.env
  const proxies = config.mode === 'system' ? [HTTP_PROXY, http_proxy, HTTPS_PROXY, https_proxy] : [config.url]
  for (const address of proxies) {
    if (!address) continue
    const url = URL.parse(address)
    if (url?.hostname !== '127.0.0.1' || !['http:', 'https:'].includes(url.protocol)) return
  }
  if (config.mode === 'custom') return config
  const url = http_proxy ?? HTTP_PROXY
  return url ? { mode: 'custom', url, noProxy: no_proxy ?? NO_PROXY ?? '' } as const : { mode: 'direct' } as const
}

function read(dir: string, file: string) {
  const path = join(dir, file)
  if (!existsSync(path)) return {}
  try { return JSON.parse(readFileSync(path, 'utf8')) }
  catch { throw Error(`无法读取 ${file}，请检查文件和 JSON 格式`) }
}

function save(dir: string, file: string, value: unknown) {
  const path = join(dir, file)
  const temp = path + '.' + crypto.randomUUID()
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}

function skill(markdown: string, enabled: boolean, source: Skill['source'] = '工作台'): Skill {
  if (typeof markdown !== 'string') throw Error('请提供 SKILL.md 内容')
  const { frontmatter, body } = parseFrontmatter(markdown)
  const { name, description } = frontmatter
  if (typeof name !== 'string' || !name.trim() || typeof description !== 'string' || !description.trim() || !body.trim()) {
    throw Error('SKILL.md 需要在开头的 --- 区块中填写 name 和 description，并提供技能正文')
  }
  if (enabled && frontmatter['disable-model-invocation'] === true) throw Error('此技能声明仅供手动调用，不能自动加载')
  const metadata = frontmatter.metadata
  const tag = frontmatter.version ?? (metadata && typeof metadata === 'object' && 'version' in metadata ? metadata.version : undefined)
  const version = typeof tag === 'number' || typeof tag === 'string' && tag.trim()
    ? '版本 ' + tag : '指纹 ' + createHash('sha256').update(markdown).digest('hex').slice(0, 12)
  return { name: name.trim(), description: description.trim(), markdown, enabled, version,
    source: source === '本机 Pi' || source === '文件' ? source : '工作台' }
}

function preferences(dir: string): Profile {
  const data = read(dir, profile)
  const settings = { compaction: defaults.compaction, ...(data.settings ?? defaults) }
  if (!Value.Check(settingsSchema, settings)) throw Error('请检查 Pi 运行设置')
  const skills: Skill[] = (data.skills ?? []).map(({ markdown, enabled, source }: Skill) => skill(markdown, enabled, source))
  const disabled = data.disabled ?? []
  if (!Array.isArray(disabled) || disabled.some(name => !switches.includes(name))) throw Error('请检查内置工具配置')
  return { settings, skills, disabled, extensions: data.extensions ?? [] }
}

export function sessionPreferences(dir: string, overrides: Options = {}, trial = false) {
  const profile = preferences(dir)
  const { flags = {}, instructions: personal } = overrides
  const { thinking, retry, compaction } = { ...profile.settings, ...overrides }
  const instructions = [profile.settings.instructions, personal].filter(Boolean).join('\n\n')
  const disabled = switches.filter(t => profile.disabled.includes(t) || flags['tools:' + t] === false)
  const extensions = trial ? [] : profile.extensions.filter(e => flags['extensions:' + e.name] !== false)
  const settingsManager = SettingsManager.inMemory({
    defaultThinkingLevel: thinking === 'auto' ? undefined : thinking,
    retry: { enabled: retry }, compaction: { enabled: compaction },
  })
  const enabled = trial ? [] : profile.skills.filter(s => s.enabled && flags['skills:' + s.name] !== false)
  const registered = enabled.length ? registeredMethodNames(dir) : new Set<string>()
  function unavailable({ name, source }: Skill) {
    if (registered.has(name)) return `已有同名预置方法 ${name}，不能用单文件代替`
    if (source === '本机 Pi') return `${name} 只有扫描正文，未核实完整方法包`
  }
  const singleFiles = enabled.filter(s => !unavailable(s))
  const skillRevision = createHash('sha256').update(JSON.stringify(singleFiles)).digest('hex')
  const tools: ToolDefinition[] = enabled.length ? [defineTool({
    name: 'load_skill', label: '读取单文件技能',
    description: '只提供单文件正文，不加载方法包、配套材料或脚本。可用单文件：' +
      JSON.stringify(singleFiles.map(({ name, description }) => ({ name, description }))),
    parameters: Type.Object({ name: text }, { additionalProperties: false }),
    async execute(_, { name }) {
      const selected = enabled.find(s => s.name === name)
      if (!selected) throw Error('没有这项已启用的技能')
      const reason = unavailable(selected)
      if (reason) throw Error(reason)
      return { content: [{ type: 'text', text: parseFrontmatter(selected.markdown).body }], details: undefined }
    },
  })] : []
  async function options(cwd: string, systemPrompt: string, custom: ToolDefinition[], observers: InlineExtension[] = []) {
    const resourceLoader = await loadResources(dir, cwd, settingsManager, !trial && !disabled.includes('codemode'), systemPrompt, instructions, observers)
    return { cwd, agentDir: join(dir, 'agent'), resourceLoader, settingsManager, ...toolSelection([...custom, ...tools], disabled) }
  }
  return { settingsManager, instructions, tools, skillRevision, options, verify: () => extensionPaths(dir, extensions), hasExtensions: extensions.some(item => item.enabled) }
}

export function extensionCatalog(dir: string) {
  const enabled = read(dir, profile).extensions?.filter((item: InstalledExtension) => item.enabled)
  return enabled?.length ? createHash('sha256').update(JSON.stringify(enabled)).digest('hex') : undefined
}

function service(name: string, config: unknown): Service {
  const entry = validateMcpServerConfig(name, config)
  if (entry.kind === 'invalid') throw Error('请检查 MCP 名称、连接地址或启动配置：' + entry.error)
  const { enabled, readOnly = [] } = entry.config
  if (!Value.Check(Type.Array(text), readOnly)) throw Error('免确认工具必须是工具名列表')
  return { name, transport: entry.kind, enabled: enabled !== false, readOnly }
}

function current(dir: string) {
  const config = preferences(dir)
  const document = read(dir, mcp)
  const servers = new Map(Object.entries(document.mcpServers ?? {}))
  if (servers.has(controlName)) throw Error('pi-switchboard 是内置 MCP 的保留名称，请重命名外部服务')
  const services = Array.from(servers, ([name, config]) => service(name, config))
  services.push({ name: controlName, transport: 'builtin', enabled: document.switchboardEnabled !== false, readOnly: readOnlyCommands })
  const network = networkConfig(dir)
  const revision = createHash('sha256').update(JSON.stringify([config, document, network])).digest('hex')
  const view: Capabilities = { ...config, network: networkView(network), services, revision, piVersion: VERSION }
  return { view, document, servers, config, network }
}

export function capabilitySummary(dir: string) {
  const { view } = current(dir)
  const entry = ({ name, enabled }: { name: string; enabled: boolean }) => ({ name, enabled })
  return { revision: view.revision, services: view.services.map(entry), skills: view.skills.map(entry),
    extensions: view.extensions.map(entry), tools: switches.map(name => ({ name, enabled: !view.disabled.includes(name) })) }
}

export function mountCapabilities(app: Express, dir: string, resetExtensions: () => Promise<void>) {
  app.get('/api/methods', (_, res) => res.json(listMethods(dir)))
  app.get('/api/capabilities', (_, res) => res.json(current(dir).view))
  app.post('/api/capabilities/network/test', async (req, res) => {
    const { view, network } = current(dir)
    if (req.body?.revision !== view.revision) return res.status(409).send('配置已更新，请刷新页面后重试')
    res.json(await testNetwork(parseNetwork(req.body.network, network), req.body.target))
  })
  app.post('/api/capabilities/local', async (req, res) => {
    if (req.body?.section === 'extensions') return res.json(await localExtensions(dir))
    if (req.body?.section !== 'skills') throw Error('请选择要扫描的能力')
    const { skills } = loadSkillsFromDir({ dir: join(getAgentDir(), 'skills'), source: 'user' })
    if (req.body.index === undefined) return res.json(skills.map(({ name, description, disableModelInvocation }) =>
      ({ name, description, enabled: !disableModelInvocation })))
    const item = Number.isInteger(req.body.index) && skills[req.body.index]
    if (!item || item.name !== req.body.name) throw Error('技能列表已变化，请重新扫描')
    res.json({ markdown: readFileSync(item.filePath, 'utf8') })
  })
  app.post('/api/capabilities/discover', async (req, res) => {
    const { view } = current(dir)
    const { revision, section, name } = req.body ?? {}
    if (revision !== view.revision) return res.status(409).send('配置已更新，请刷新页面后重试')
    const controller = new AbortController()
    res.on('close', () => controller.abort())
    if (section === 'extensions') {
      const item = view.extensions.find(e => e.name === name && e.enabled)
      if (!item) throw Error('请先启用该扩展')
      return res.json(await inspectExtension(dir, item, controller.signal))
    }
    if (section !== 'mcp' || !view.services.some(s => s.enabled && s.name === name)) throw Error('请先启用该 MCP 服务')
    res.json(await piMcpTools(dir, '能力检查', controller.signal, {}, undefined, 'inspect').inspect(name))
  })
  app.get('/api/models', async (req, res) => {
    const { catalog } = await import('./catalog.ts')
    const models = await catalog()
    res.json(req.query.defaults ? { models, defaultModel: preferences(dir).settings.defaultModel } : models)
  })
  app.post('/api/capabilities', async (req, res) => {
    const { view, servers, document, config, network } = current(dir)
    const { revision, section, action, name, enabled, settings, markdown, connection, readOnly } = req.body ?? {}
    if (revision !== view.revision) return res.status(409).send('配置已更新，请刷新页面后重试')
    if (section === 'network') {
      save(dir, networkFile, parseNetwork(req.body.network, network))
    } else if (section === 'settings') {
      if (!Value.Check(settingsSchema, settings)) throw Error('请检查 Pi 运行设置')
      save(dir, profile, { ...config, settings })
    } else if (section === 'tools') {
      if (!switches.includes(name) || typeof enabled !== 'boolean') throw Error('请选择内置工具及启用状态')
      const disabled = config.disabled.filter(t => t !== name)
      if (!enabled) disabled.push(name)
      save(dir, profile, { ...config, disabled })
    } else if (section === 'extensions') {
      const entries = new Map(config.extensions.map(e => [e.name, e]))
      const previous = entries.get(name)
      if (action === 'install') {
        const next = await install(dir, req.body)
        if (revision !== current(dir).view.revision) return res.status(409).send('配置已更新，请刷新页面后重试')
        entries.set(next.name, next)
      } else if (!previous) throw Error('未找到该扩展')
      else if (action === 'remove') entries.delete(name)
      else if (action === 'edit' && typeof enabled === 'boolean') entries.set(name, { ...previous, enabled })
      else throw Error('请选择扩展操作')
      const extensions = [...entries.values()]
      save(dir, profile, { ...config, extensions })
      if (previous) discard(dir, previous, extensions)
      if (previous?.enabled || enabled) await resetExtensions()
    } else {
      if (!['add', 'edit', 'remove'].includes(action) || (action !== 'remove' && typeof enabled !== 'boolean')) {
        throw Error('请指定操作和启用状态')
      }
      if (section === 'skills') {
        const skills = new Map(view.skills.map(s => [s.name, s]))
        const previous = skills.get(name)
        if (action !== 'add' && !previous) throw Error('找不到该技能')
        if (action === 'remove') skills.delete(name)
        else {
          const next = skill(markdown ?? previous?.markdown, enabled, req.body.source ?? previous?.source)
          if (action === 'edit') skills.delete(name)
          if (skills.has(next.name)) throw Error('已有同名技能')
          skills.set(next.name, next)
        }
        save(dir, profile, { ...config, skills: [...skills.values()] })
      } else if (section === 'mcp' && name === controlName) {
        if (action !== 'edit' || connection !== undefined || readOnly !== undefined) throw Error('内置 MCP 只能启停，不可替换连接或移除')
        save(dir, mcp, { ...document, switchboardEnabled: enabled })
      } else if (section === 'mcp') {
        if (typeof name !== 'string' || !name) throw Error('请填写服务名称')
        if (action === 'add' ? servers.has(name) : !servers.has(name)) throw Error(action === 'add' ? '已有同名服务' : '找不到该服务')
        if (action === 'remove') servers.delete(name)
        else {
          const next = { ...connection ?? servers.get(name), enabled, ...readOnly !== undefined && { readOnly } }
          service(name, next)
          servers.set(name, next)
        }
        save(dir, mcp, { ...document, mcpServers: Object.fromEntries(servers) })
      } else throw Error('请选择配置类别')
    }
    res.json(current(dir).view)
  })
}
