import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { DefaultPackageManager, getAgentDir, SettingsManager } from '@earendil-works/pi-coding-agent'
import type { LocalExtension } from './extensions.ts'

const fast = '@calesennett/pi-codex-fast'
type ExtensionPackage = { item: LocalExtension; paths: string[] }

function describe(root: string, paths: string[]): ExtensionPackage {
  const file = join(root, 'package.json')
  const manifest = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const data = manifest ? JSON.parse(manifest) : {}
  const name = typeof data.name === 'string' && /^(?:@[\w.-]+\/)?[\p{L}\w.-]+$/u.test(data.name) ? data.name : basename(root)
  const version = typeof data.version === 'string' && /^[\w.+-]+$/.test(data.version) ? data.version : undefined
  const hash = createHash('sha256').update(JSON.stringify([root, manifest, paths]))
  for (const path of paths) hash.update(createHash('sha256').update(readFileSync(path)).digest())
  const managed = name === fast || paths.some(path => path.includes(join('node_modules', fast) + sep))
  return { item: { name, source: 'Pi 包', digest: hash.digest('hex'), version, ...managed && { managed } }, paths }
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
  return Array.from(groups, ([root, paths]) => {
    try { return describe(root, paths) }
    catch { throw Error(`Pi 包 ${basename(root)} 无法读取清单或入口，请重新扫描`) }
  })
}

export function selectPackage(packages: ExtensionPackage[], requested: LocalExtension) {
  const pkg = packages.find(({ item }) => item.name === requested.name && item.digest === requested.digest)
  if (!pkg) throw Error(`Pi 包 ${requested.name} 缺失或已改变，请重新扫描并安装，或停用该扩展`)
  if (pkg.item.managed) throw Error(`${pkg.item.name} 已由内置快捷入口接管，无需安装`)
  return pkg
}
