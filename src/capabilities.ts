import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineTool, parseFrontmatter, SettingsManager, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { validateMcpServerConfig } from '@earendil-works/pi-mcp'
import type { Express } from 'express'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'

const text = Type.String({ pattern: '\\S' })
const settingsSchema = Type.Object({
  defaultModel: Type.Union([Type.Null(), Type.Object({ provider: text, model: text })]),
  thinking: Type.Enum(['auto', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
  instructions: Type.String(), retry: Type.Boolean(), compaction: Type.Boolean(),
}, { additionalProperties: false })
export type PiSettings = Static<typeof settingsSchema>
export type Skill = { name: string; description: string; markdown: string; enabled: boolean }
export type Service = { name: string; transport: 'http' | 'stdio'; enabled: boolean; readOnly: string[] }
export type Capabilities = { settings: PiSettings; skills: Skill[]; services: Service[]; revision: string }

const defaults: PiSettings = { defaultModel: null, thinking: 'auto', instructions: '', retry: false, compaction: false }
const profile = 'capabilities.json'
const mcp = 'mcp.json'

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

function skill(markdown: string, enabled: boolean): Skill {
  if (typeof markdown !== 'string') throw Error('请提供 SKILL.md 内容')
  const { frontmatter, body } = parseFrontmatter(markdown)
  const { name, description } = frontmatter
  if (typeof name !== 'string' || !name.trim() || typeof description !== 'string' || !description.trim() || !body.trim()) {
    throw Error('SKILL.md 需要在开头的 --- 区块中填写 name 和 description，并提供技能正文')
  }
  if (enabled && frontmatter['disable-model-invocation'] === true) throw Error('此技能声明仅供手动调用，不能自动加载')
  return { name: name.trim(), description: description.trim(), markdown, enabled }
}

function preferences(dir: string) {
  const data = read(dir, profile)
  const settings = data.settings ?? defaults
  if (!Value.Check(settingsSchema, settings)) throw Error('请检查 Pi 运行设置')
  const skills: Skill[] = (data.skills ?? []).map(({ markdown, enabled }: Skill) => skill(markdown, enabled))
  return { settings, skills }
}

export function sessionPreferences(dir: string) {
  const { settings, skills } = preferences(dir)
  const { thinking, retry, compaction, instructions } = settings
  const settingsManager = SettingsManager.inMemory({
    defaultThinkingLevel: thinking === 'auto' ? undefined : thinking,
    retry: { enabled: retry }, compaction: { enabled: compaction },
  })
  const enabled = skills.filter(s => s.enabled)
  const tools: ToolDefinition[] = enabled.length ? [defineTool({
    name: 'load_skill', label: '加载技能',
    description: '当工作符合技能说明时，按名称加载并遵循技能正文。可用技能：' +
      JSON.stringify(enabled.map(({ name, description }) => ({ name, description }))),
    parameters: Type.Object({ name: text }),
    async execute(_, { name }) {
      const selected = enabled.find(s => s.name === name)
      if (!selected) throw Error('没有这项已启用的技能')
      return { content: [{ type: 'text', text: parseFrontmatter(selected.markdown).body }], details: undefined }
    },
  })] : []
  return { settingsManager, tools, appendSystemPromptOverride: () => instructions.trim() ? [instructions] : [] }
}

function service(name: string, config: unknown): Service {
  const entry = validateMcpServerConfig(name, config)
  if (entry.kind === 'invalid') throw Error('请检查 MCP 名称、连接地址或启动配置：' + entry.error)
  const { enabled, readOnly = [] } = entry.config
  if (!Value.Check(Type.Array(text), readOnly)) throw Error('免确认工具必须是工具名列表')
  return { name, transport: entry.kind, enabled: enabled !== false, readOnly }
}

function current(dir: string) {
  const { settings, skills } = preferences(dir)
  const document = read(dir, mcp)
  const servers = new Map(Object.entries(document.mcpServers ?? {}))
  const services = Array.from(servers, ([name, config]) => service(name, config))
  const revision = createHash('sha256').update(JSON.stringify([settings, skills, document])).digest('hex')
  const view: Capabilities = { settings, skills, services, revision }
  return { view, document, servers }
}

export function mountCapabilities(app: Express, dir: string) {
  app.get('/api/capabilities', (_, res) => res.json(current(dir).view))
  app.get('/api/models', async (req, res) => {
    const { catalog } = await import('./catalog.ts')
    const models = await catalog()
    res.json(req.query.defaults ? { models, defaultModel: preferences(dir).settings.defaultModel } : models)
  })
  app.post('/api/capabilities', (req, res) => {
    const { view, servers, document } = current(dir)
    const { revision, section, action, name, enabled, settings, markdown, connection, readOnly } = req.body ?? {}
    if (revision !== view.revision) return res.status(409).send('配置已更新，请刷新页面后重试')
    if (section === 'settings') {
      if (!Value.Check(settingsSchema, settings)) throw Error('请检查 Pi 运行设置')
      save(dir, profile, { settings, skills: view.skills })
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
          const next = skill(markdown ?? previous?.markdown, enabled)
          if (action === 'edit') skills.delete(name)
          if (skills.has(next.name)) throw Error('已有同名技能')
          skills.set(next.name, next)
        }
        save(dir, profile, { settings: view.settings, skills: [...skills.values()] })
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
