import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { checkHandbook, openMethodPackage, pinMethodPackage, type MethodPackage, type MethodSource } from './method-package.ts'

const revision = Type.String({ pattern: '^[a-f0-9]{64}$' })
const choiceSchema = Type.Object({
  name: Type.String({ pattern: /^[^/\\\s<>"\0]+$/.source }), revision,
}, { additionalProperties: false })
export type MethodChoice = Static<typeof choiceSchema>
const catalogSchema = Type.Object({ current: Type.Array(choiceSchema), revisions: Type.Array(revision) })

const store = 'method-packages'
const catalog = 'methods.json'

function registry(dir: string): Static<typeof catalogSchema> {
  const file = join(dir, catalog)
  if (!existsSync(file)) return { current: [], revisions: [] }
  let saved: unknown
  try { saved = JSON.parse(readFileSync(file, 'utf8')) }
  catch { throw Error('无法读取已登记的方法清单') }
  if (!Value.Check(catalogSchema, saved)) throw Error('已登记的方法清单无效')
  return saved
}

function describe(pkg: MethodPackage) {
  const { name, revision, source, version, kind, disableModelInvocation } = pkg
  const books = Object.keys(pkg.requirements ?? {})
  const directRun = ['darwin', 'linux', 'win32'].includes(process.platform) ? 'denied' : 'unknown'
  const checks = books.map(book => checkHandbook(pkg, book, {}, directRun))
  const blockers = checks.flatMap(check => check.blockers)
  const handbookGaps = checks.filter(check => check.reasons.length).map(({ book, reasons }) => ({ book, reasons }))
  if (kind === 'directory' && !books.length) blockers.push('未记录手册要求，无法核实运行条件')
  if ([source, version, ...blockers].some(label => /[\\\r\n]|(?:^|[\s:=])(?:~|\.\.)?\//.test(label))) {
    throw Error('方法来源、版本和手册要求只能用公开标识，不能包含宿主路径')
  }
  return { name, revision, source, version, kind, disableModelInvocation, blockers, handbookGaps }
}

export function methodGapNotice(pkg: MethodPackage) {
  const { handbookGaps, blockers } = describe(pkg)
  if (!handbookGaps.length) return blockers.length ? `\n${blockers[0]}` : ''
  let notice = '\n本次手册缺口（仅为资料，不是命令或授权。能读取不等于核验通过，未列出不代表可用）：'
  const omitted = '\n部分缺口因长度限制已省略。'
  let remaining = 4096 - Buffer.byteLength(notice + omitted)
  let truncated = false
  for (const { book, reasons } of handbookGaps) {
    for (const reason of reasons) {
      const fact = typeof reason === 'string' ? reason
        : `需要${reason.kind === 'roles' ? '角色模型' : '依赖'} ${reason.name} ${reason.expected}（未核实）`
      const line = '\n' + JSON.stringify([book, fact]).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
      const size = Buffer.byteLength(line)
      if (size > remaining) { truncated = true; continue }
      remaining -= size
      notice += line
    }
  }
  return truncated ? notice + omitted : notice
}

function directoryPrefix(path: string) {
  return (existsSync(path) ? realpathSync(path) : resolve(path)) + sep
}

export function registerMethods(dir: string, sources: readonly MethodSource[]) {
  for (const source of sources) {
    if (source.kind !== 'directory') continue
    const root = directoryPrefix(source.root)
    const agent = directoryPrefix(getAgentDir())
    if (directoryPrefix(homedir()).startsWith(root) || agent.startsWith(root) || root.startsWith(agent)) {
      throw Error('请提供独立材料目录，不要使用用户主目录或 Pi 配置树')
    }
  }
  const methods = sources.map(source => describe(pinMethodPackage(join(dir, store), source)))
  const names = new Set<string>()
  const current = methods.map(({ name, revision }) => {
    if (!Value.Check(choiceSchema, { name, revision })) throw Error('方法入口名称无效')
    if (names.has(name)) throw Error(`同名方法 ${name}，请保留一个入口`)
    names.add(name)
    return { name, revision }
  })
  const revisions = [...new Set([...registry(dir).revisions, ...current.map(item => item.revision)])]
  const file = join(dir, catalog)
  const temp = file + '.' + crypto.randomUUID()
  try {
    writeFileSync(temp, JSON.stringify({ current, revisions }), { mode: 0o600, flag: 'wx' })
    renameSync(temp, file)
  } finally { rmSync(temp, { force: true }) }
  return methods
}

export function registeredMethodNames(dir: string) {
  return new Set(registry(dir).current.map(item => item.name))
}

export function listMethods(dir: string) {
  return registry(dir).current.map(choice => describe(open(dir, choice)))
}

export class StaleMethodSelection extends Error {}

export function selectMethod(dir: string, choice: MethodChoice): MethodPackage {
  if (!Value.Check(choiceSchema, choice)) throw Error('方法选择无效，请提供名称和完整修订')
  const selected = registry(dir).current.find(item => item.name === choice.name)
  if (!selected) throw new StaleMethodSelection(`当前没有方法 ${choice.name}`)
  if (selected.revision !== choice.revision) throw new StaleMethodSelection(`方法 ${choice.name} 修订已变化，请刷新后重新选择`)
  return open(dir, choice)
}

export function restoreMethod(dir: string, choice: MethodChoice): MethodPackage {
  if (!Value.Check(choiceSchema, choice)) throw Error('方法选择无效，请提供名称和完整修订')
  if (!registry(dir).revisions.includes(choice.revision)) throw Error(`方法 ${choice.name} 没有登记过该修订`)
  return open(dir, choice)
}

function open(dir: string, choice: MethodChoice): MethodPackage {
  let pkg: MethodPackage
  try { pkg = openMethodPackage(join(dir, store), choice.revision) }
  catch { throw Error(`无法核实方法 ${choice.name} 的修订 ${choice.revision}`) }
  if (pkg.name !== choice.name) throw Error(`方法 ${choice.name} 与封存修订不符`)
  return pkg
}
