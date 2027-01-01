import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { DefaultPackageManager, getAgentDir, SettingsManager } from '@earendil-works/pi-coding-agent'
import type { LocalExtension } from './extensions.ts'
import { pinFile, readPinnedFile, type ExtensionEntry } from './extension-snapshot.ts'

const fast = '@calesennett/pi-codex-fast'
type ExtensionPackage = { item: LocalExtension; entries: ExtensionEntry[] }

function dependencyPath(root: string, source: string, name: string) {
  if (/^\.\/[\w-][\w.-]*\.[cm]?[jt]s$/.test(name)) return join(dirname(source), name)
  if (dirname(source) !== root || isBuiltin(name) || !/^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/.test(name)) return
  const folder = join(root, 'node_modules', name)
  const manifest = join(folder, 'package.json')
  if (existsSync(manifest)) {
    const pkg = JSON.parse(readPinnedFile(pinFile(manifest)).toString())
    if (pkg.exports !== undefined || pkg.main !== undefined && !['index.js', './index.js'].includes(pkg.main)) return
  }
  return join(folder, 'index.js')
}

// Parse imports as data. Never resolve against the host, run package scripts or copy an entire directory.
async function packageDependencies(root: string, path: string, bytes: Buffer, declared: Set<string>, hash: ReturnType<typeof createHash>) {
  const { default: ts } = await import('typescript')
  const sources = new Map([[path, bytes]])
  const dependencies = []
  for (const [source, content] of sources) {
    const module = ts.createSourceFile(source, content.toString(), ts.ScriptTarget.Latest)
    for (const statement of module.statements) {
      if (!(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement))) continue
      const specifier = statement.moduleSpecifier
      if (!specifier || !ts.isStringLiteral(specifier)) continue
      if (ts.isImportDeclaration(statement) ? statement.importClause?.isTypeOnly : statement.isTypeOnly) continue
      const target = dependencyPath(root, source, specifier.text)
      if (!target || sources.has(target) || declared.has(target) || !existsSync(target)) continue
      const file = pinFile(target)
      const data = readPinnedFile(file)
      sources.set(target, data)
      dependencies.push(file)
      hash.update(JSON.stringify(relative(root, target))).update(createHash('sha256').update(data).digest())
    }
  }
  return dependencies
}

async function describe(root: string, paths: string[]): Promise<ExtensionPackage> {
  const file = join(root, 'package.json')
  const manifest = existsSync(file) ? readPinnedFile(pinFile(file)).toString() : ''
  const data = manifest ? JSON.parse(manifest) : {}
  const name = typeof data.name === 'string' && /^(?:@[\w.-]+\/)?[\p{L}\w.-]+$/u.test(data.name) ? data.name : basename(root)
  const version = typeof data.version === 'string' && /^[\w.+-]+$/.test(data.version) ? data.version : undefined
  const hash = createHash('sha256').update(JSON.stringify([root, manifest, paths]))
  const declared = new Set<string>()
  for (const spec of Array.isArray(data.pi?.extensions) ? data.pi.extensions : []) {
    if (typeof spec === 'string') declared.add(resolve(root, spec))
  }
  const entries: ExtensionEntry[] = []
  for (const path of paths) {
    const local = relative(root, path)
    if (local === '..' || local.startsWith(`..${sep}`) || !/\.[cm]?[jt]s$/.test(path)) throw Error('扩展入口不在包内')
    const entry = pinFile(path)
    const bytes = readPinnedFile(entry)
    hash.update(createHash('sha256').update(bytes).digest())
    const dependencies = dirname(path) === root && declared.has(path)
      ? await packageDependencies(root, path, bytes, declared, hash) : []
    entries.push({ entry, dependencies })
  }
  const managed = name === fast || paths.some(path => path.includes(join('node_modules', fast) + sep))
  return { item: { name, source: 'Pi 包', digest: hash.digest('hex'), version, ...managed && { managed } }, entries }
}

export async function extensionPackages(): Promise<ExtensionPackage[]> {
  const agentDir = getAgentDir()
  const file = join(agentDir, 'settings.json')
  const auto = join(agentDir, 'extensions')
  const groups = new Map<string, string[]>()
  try {
    const { packages, extensions } = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : {}
    const settingsManager = SettingsManager.inMemory({ packages, extensions }, { projectTrusted: false })
    const manager = new DefaultPackageManager({ cwd: agentDir, agentDir, settingsManager })
    const resolved = await manager.resolve(async () => 'skip')
    const local = settingsManager.getExtensionPaths().filter(p => !/^[+!-]/.test(p))
      .map(p => resolve(agentDir, p.replace(/^~(?=[/\\])/, homedir())))
    for (const { path, enabled, metadata } of resolved.extensions) {
      if (!enabled || metadata.scope !== 'user' || dirname(path) === auto) continue
      const root = metadata.packageRoot ?? (path.startsWith(auto + sep)
        ? join(auto, relative(auto, path).split(sep)[0])
        : local.find(dir => path.startsWith(dir + sep)) ?? path)
      // A local package without a manifest can resolve to the directory itself.
      const entry = statSync(path).isDirectory()
        ? ['index.ts', 'index.js'].map(name => join(path, name)).find(existsSync) : path
      if (!entry) continue
      const paths = groups.get(root) ?? []
      paths.push(entry)
      groups.set(root, paths)
    }
  } catch { throw Error('无法解析个人 Pi 扩展配置，请检查设置后重新扫描') }
  const result: ExtensionPackage[] = []
  for (const [root, paths] of groups) {
    try { result.push(await describe(root, paths)) }
    catch { throw Error(`Pi 包 ${basename(root)} 无法读取清单、入口或依赖，请重新扫描`) }
  }
  return result
}

export function selectPackage(packages: ExtensionPackage[], requested: LocalExtension) {
  const pkg = packages.find(({ item }) => item.name === requested.name && item.digest === requested.digest)
  if (!pkg) throw Error(`Pi 包 ${requested.name} 缺失或已改变，请重新扫描并安装，或停用该扩展`)
  if (pkg.item.managed) throw Error(`${pkg.item.name} 已由内置快捷入口接管，无需安装`)
  return pkg
}
