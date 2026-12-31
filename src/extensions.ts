import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import {
  createCodemodeExtension, DefaultResourceLoader, getAgentDir, SettingsManager, type ToolDefinition, type ExtensionFactory,
} from '@earendil-works/pi-coding-agent'

const projectTools = ['read', 'ls', 'grep', 'edit', 'write', 'bash']
export const switches = ['codemode', 'image_gen', ...projectTools]
const hostTools = [...projectTools, 'powershell', 'find']
const reserved = new Set([...hostTools, 'codemode', 'image_gen', 'load_skill', 'mcp_list', 'mcp_call', 'read_work_brief', 'prepare_handoff',
  'read_board', 'post_board', 'record_documentation', 'deliver_feedback', 'verify_feedback', 'ask_human', 'dispatch_team', 'consult', 'request_review'])

export type LocalExtension = { name: string; source: 'Pi' | '工作台'; digest: string }
export type InstalledExtension = LocalExtension & { enabled: boolean }
export type ExtensionInfo = { tools: { name: string; description: string; exposure: string }[]; events: string[] }
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function candidates(dir: string) {
  const sources = { Pi: join(getAgentDir(), 'extensions'), 工作台: join(dir, 'extensions') }
  return (Object.keys(sources) as LocalExtension['source'][]).flatMap(source => {
    const folder = sources[source]
    if (!existsSync(folder)) return []
    return readdirSync(folder, { withFileTypes: true })
      .filter(f => f.isFile() && /\.(js|ts)$/.test(f.name) && !f.name.endsWith('.d.ts'))
      .map(({ name }) => ({ name, source, path: join(folder, name) }))
  })
}

export function localExtensions(dir: string): LocalExtension[] {
  return candidates(dir).map(({ name, source, path }) => ({ name, source, digest: digest(readFileSync(path)) }))
}

function file(dir: string, item: LocalExtension) {
  if (!/^[0-9a-f]{64}$/.test(item.digest) || !/\.(js|ts)$/.test(item.name)) throw Error('扩展记录无效')
  return join(dir, 'installed', item.digest + extname(item.name))
}

export function install(dir: string, requested: LocalExtension): InstalledExtension {
  const candidate = candidates(dir).find(c => c.name === requested.name && c.source === requested.source)
  if (!candidate) throw Error('未找到本机扩展，请重新扫描')
  const bytes = readFileSync(candidate.path)
  if (digest(bytes) !== requested.digest) throw Error('扩展内容已变化，请重新扫描')
  const item = { name: candidate.name, source: candidate.source, digest: requested.digest, enabled: false }
  mkdirSync(join(dir, 'installed'), { recursive: true })
  const target = file(dir, item)
  if (!existsSync(target) || digest(readFileSync(target)) !== item.digest) writeFileSync(target, bytes, { mode: 0o600 })
  return item
}

export function discard(dir: string, item: InstalledExtension, remaining: InstalledExtension[]) {
  if (!remaining.some(other => file(dir, other) === file(dir, item))) rmSync(file(dir, item), { force: true })
}

export async function loadResources(dir: string, cwd: string, settingsManager: SettingsManager,
  extensions: InstalledExtension[], codemode: boolean, systemPrompt: string, instructions: string, observer?: ExtensionFactory) {
  const enabled = extensions.filter(item => item.enabled)
  const additionalExtensionPaths = enabled.map(item => {
    const path = file(dir, item)
    if (!existsSync(path) || digest(readFileSync(path)) !== item.digest) throw Error(`扩展 ${item.name} 缺失或已改变，请重新安装或停用`)
    return path
  })
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: join(dir, 'agent'), settingsManager, noExtensions: true, noContextFiles: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, additionalExtensionPaths,
    extensionFactories: [...codemode ? [createCodemodeExtension({ models: false })] : [], ...observer ? [observer] : []],
    systemPrompt, appendSystemPrompt: [], appendSystemPromptOverride: () => instructions.trim() ? [instructions] : [],
  })
  await resourceLoader.reload()
  const loaded = resourceLoader.getExtensions()
  if (loaded.errors.length) throw Error('Pi 扩展加载失败，请检查入口文件和依赖，或停用该扩展')
  const names = new Set(reserved)
  for (const path of additionalExtensionPaths) {
    const extension = loaded.extensions.find(e => e.resolvedPath === path)
    if (!extension) throw Error('Pi 未加载指定的扩展，请检查扩展入口')
    for (const name of extension.tools.keys()) {
      if (names.has(name)) throw Error(`扩展工具 ${name} 与已有工具重名`)
      names.add(name)
    }
  }
  return resourceLoader
}

export async function inspectExtension(dir: string, item: InstalledExtension): Promise<ExtensionInfo> {
  const loader = await loadResources(dir, dir, SettingsManager.inMemory(), [item], false, '', '')
  const [extension] = loader.getExtensions().extensions
  return {
    tools: Array.from(extension.tools.values(), ({ definition: t }) => ({
      name: t.name, description: t.description, exposure: t.exposure ?? 'direct',
    })),
    events: [...extension.handlers.keys()],
  }
}

export function toolSelection(custom: ToolDefinition[], disabled: string[]) {
  const customTools = custom.filter(t => !disabled.includes(t.name))
  // noTools 只取消激活。没有副本实现时，也要从 Pi 的工具目录排除宿主版本。
  const excludeTools = hostTools.filter(name => !customTools.some(t => t.name === name))
  return { customTools, excludeTools, noTools: 'builtin' as const, tools: disabled.includes('codemode') ? undefined : ['+codemode'] }
}
