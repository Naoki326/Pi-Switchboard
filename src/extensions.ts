import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { extensionPackages, selectPackage } from './extension-packages.ts'
import { openExtensionChannel } from './extension-channel.ts'
import type { ExtensionEntry } from './extension-snapshot.ts'
import {
  createCodemodeExtension, DefaultResourceLoader, getAgentDir, SettingsManager, type ToolDefinition, type InlineExtension,
} from '@earendil-works/pi-coding-agent'

const projectTools = ['read', 'ls', 'grep', 'edit', 'write', 'bash']
export const switches = ['codemode', 'image_gen', ...projectTools]
const hostTools = [...projectTools, 'powershell', 'find']
const reserved = new Set([...hostTools, 'codemode', 'image_gen', 'load_skill', 'mcp_list', 'mcp_call', 'read_work_brief', 'prepare_handoff', 'complete_task', 'submit_delivery', 'artifact_help', 'prepare_artifact', 'prepare_handback', 'check_artifact_view',
  'read_board', 'post_board', 'record_documentation', 'deliver_feedback', 'verify_feedback', 'ask_human', 'dispatch_team', 'consult', 'request_review'])

export type LocalExtension = { name: string; source: 'Pi' | '工作台' | 'Pi 包'; digest: string; version?: string; managed?: boolean }
export type InstalledExtension = LocalExtension & { enabled: boolean }
type Registration = { name: string; description?: string }
export type ExtensionInfo = {
  tools: { name: string; description: string; exposure: string }[]; events: string[]
  commands: Registration[]; flags: Registration[]
}
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function candidates(dir: string) {
  const sources = { Pi: join(getAgentDir(), 'extensions'), 工作台: join(dir, 'extensions') }
  return (Object.keys(sources) as (keyof typeof sources)[]).flatMap(source => {
    const folder = sources[source]
    if (!existsSync(folder)) return []
    return readdirSync(folder, { withFileTypes: true })
      .filter(f => f.isFile() && /\.(js|ts)$/.test(f.name) && !f.name.endsWith('.d.ts'))
      .map(({ name }) => ({ name, source, path: join(folder, name) }))
  })
}

export async function localExtensions(dir: string): Promise<LocalExtension[]> {
  const files = candidates(dir).map(({ name, source, path }) => ({ name, source, digest: digest(readFileSync(path)) }))
  return [...files, ...(await extensionPackages()).map(pkg => pkg.item)]
}

function file(dir: string, item: LocalExtension) {
  if (!/^[0-9a-f]{64}$/.test(item.digest) || !/\.(js|ts)$/.test(item.name)) throw Error('扩展记录无效')
  return join(dir, 'installed', item.digest + extname(item.name))
}

export async function install(dir: string, requested: LocalExtension): Promise<InstalledExtension> {
  if (requested.source === 'Pi 包') {
    const { item } = selectPackage(await extensionPackages(), requested)
    return { ...item, enabled: false }
  }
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
  if (item.source === 'Pi 包') return
  const path = file(dir, item)
  if (!remaining.some(other => other.source !== 'Pi 包' && file(dir, other) === path)) rmSync(path, { force: true })
}

export async function loadResources(dir: string, cwd: string, settingsManager: SettingsManager,
  codemode: boolean, systemPrompt: string, instructions: string, observers: InlineExtension[] = []) {
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: join(dir, 'agent'), settingsManager, noExtensions: true, noContextFiles: true,
    noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [...codemode ? [createCodemodeExtension({ models: false })] : [], ...observers],
    systemPrompt, appendSystemPrompt: [], appendSystemPromptOverride: () => instructions.trim() ? [instructions] : [],
  })
  await resourceLoader.reload()
  const failure = resourceLoader.getExtensions().errors[0]
  if (failure) throw Error(`Pi 内置扩展加载失败：${loadFailure(failure.error)}`)
  return resourceLoader
}

export async function extensionPaths(dir: string, extensions: InstalledExtension[]) {
  const enabled = extensions.filter(item => item.enabled)
  const packages = enabled.some(item => item.source === 'Pi 包') ? await extensionPackages() : []
  const owners = new Map<string | ExtensionEntry, string>()
  for (const item of enabled) {
    if (item.source === 'Pi 包') {
      for (const entry of selectPackage(packages, item).entries) owners.set(entry, item.name)
    } else {
      const path = file(dir, item)
      if (!existsSync(path) || digest(readFileSync(path)) !== item.digest) throw Error(`扩展 ${item.name} 缺失或已改变，请重新安装或停用`)
      owners.set(path, item.name)
    }
  }
  return owners
}

function loadFailure(error: string) {
  const conflict = error.match(/^(Tool|Flag) "([\w.-]+)" conflicts with /)
  if (conflict) return `${conflict[1] === 'Tool' ? '工具' : '选项'} ${conflict[2]} 重名`
  if (error.includes('does not export a valid factory')) return '入口未默认导出扩展函数'
  if (error.includes('must define an object parameter schema')) return '工具未声明对象参数结构'
  if (error.includes('must define handler()')) return '命令缺少处理函数'
  if (error.includes('Invalid default for flag')) return '选项的默认值类型错误'
  if (/Cannot find (module|package)|Module not found/.test(error)) return '找不到依赖模块'
  if (/SyntaxError|ParseError|Unexpected token/.test(error)) return '入口或依赖存在语法错误'
  return '扩展初始化出错，请检查入口代码和依赖'
}

export async function openExtensions(owners: Map<string | ExtensionEntry, string>, signal: AbortSignal) {
  const paths = [...owners.keys()]
  const channel = await openExtensionChannel(signal, paths)
  const names = new Set(reserved)
  try {
    const entries = channel.entries.map((entry, index) => {
      const owner = owners.get(paths[index])!
      if ('error' in entry) throw Error(`Pi 扩展 ${owner} 加载失败：${loadFailure(entry.error)}`)
      for (const { name } of entry.tools) {
        if (names.has(name)) throw Error(`扩展 ${owner} 的工具 ${name} 与已有工具重名`)
        names.add(name)
      }
      return { ...entry, owner, index }
    })
    return { ...channel, entries }
  } catch (error) {
    await channel.close()
    throw error
  }
}

export async function inspectExtension(dir: string, item: InstalledExtension, signal: AbortSignal): Promise<ExtensionInfo> {
  const channel = await openExtensions(await extensionPaths(dir, [item]), signal)
  const registration = ({ name, description }: Registration) => ({ name, description })
  try {
    if (channel.issues.length) throw Error(channel.issues.map(e => `${item.name} · ${e.event} · ${e.error}`).join('\n'))
    return {
      tools: channel.entries.flatMap(e => e.tools.map(({ name, description, exposure }) => ({ name, description, exposure }))),
      events: [...new Set(channel.entries.flatMap(e => e.events))],
      commands: channel.commands.map(registration),
      flags: channel.entries.flatMap(e => e.flags.map(registration)),
    }
  } finally { await channel.close() }
}

export function toolSelection(custom: ToolDefinition[], disabled: string[]) {
  const customTools = custom.filter(t => !disabled.includes(t.name) && !(t.name === 'check_artifact_view' && disabled.includes('read')))
  // noTools 只取消激活。没有副本实现时，也要从 Pi 的工具目录排除宿主版本。
  const excludeTools = hostTools.filter(name => !customTools.some(t => t.name === name))
  return { customTools, excludeTools, noTools: 'builtin' as const, tools: disabled.includes('codemode') ? undefined : ['+codemode'] }
}
