import { createHash } from 'node:crypto'
import {
  accessSync, chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { loadSkillsFromDir } from '@earendil-works/pi-coding-agent'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'

const text = Type.String({ pattern: '\\S' })
const bindings = Type.Record(Type.String(), text, { propertyNames: text })
const requirements = Type.Object({
  worker: Type.Optional(text), files: Type.Optional(Type.Array(text)), executables: Type.Optional(Type.Array(text)),
  dependencies: Type.Optional(bindings), roles: Type.Optional(bindings),
}, { additionalProperties: false })
const originSchema = Type.Object({
  kind: Type.Enum(['directory', 'single']), source: text, version: text, entry: text,
  requirements: Type.Optional(Type.Record(Type.String(), requirements)),
}, { additionalProperties: false })
type Origin = Static<typeof originSchema>
export type MethodEnvironment = Pick<Static<typeof requirements>, 'dependencies' | 'roles'>
export type MethodSource = Omit<Origin, 'kind' | 'entry'> & (
  | { kind: 'directory'; root: string; entry: string }
  | { kind: 'single'; markdown: string }
)
type Skill = { name: string; entry: string; disableModelInvocation: boolean }
const manifest = Symbol('method files')
type Snapshot = { revision: string; [manifest]: ReadonlyMap<string, string> }
export type MethodPackage = Readonly<Origin & Skill & Snapshot & { root: string; skills: readonly Readonly<Skill>[] }>

function file(path: string) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1) throw Error(`方法资源不是独立文件：${path}`)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw Error(`方法资源已变化：${path}`)
    return readFileSync(fd)
  } finally { closeSync(fd) }
}

function resourcePath(path: string) {
  if (/[\\\0]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw Error(`方法包相对路径无效：${path}`)
  }
  return path
}

function parseOrigin(json: string): Origin {
  const origin: unknown = JSON.parse(json, (_, value) => Object.freeze(value))
  if (!Value.Check(originSchema, origin)) throw Error('方法来源、版本或手册要求无效')
  resourcePath(origin.entry)
  for (const [path, needs] of Object.entries(origin.requirements ?? {})) {
    resourcePath(path)
    if (needs.worker) resourcePath(needs.worker)
    needs.files?.forEach(resourcePath)
    needs.executables?.forEach(resourcePath)
  }
  return origin
}

function directory(path: string) {
  if (!isAbsolute(path) || !lstatSync(resolve(path)).isDirectory()) throw Error(`方法包目录无效：${path}`)
  return realpathSync(path)
}

export function readMethodResource(pkg: MethodPackage, path: string) {
  const expected = pkg[manifest].get(resourcePath(path))
  if (!expected) throw Error(`方法修订中没有该路径：${path}`)
  const parts = path.split('/')
  const name = parts.pop()!
  let dir = directory(pkg.root)
  for (const part of parts) dir = directory(join(dir, part))
  const full = join(dir, name)
  const bytes = file(full)
  if (fingerprint(lstatSync(full).mode & 0o7777, bytes) !== expected) throw Error(`方法修订不符：${path}`)
  return bytes
}

export type HandbookReason = string | { kind: keyof MethodEnvironment; name: string; expected: string; actual?: string }

export function checkHandbook(pkg: MethodPackage, playbook: string, available: MethodEnvironment,
  directRun: 'static' | 'denied' | 'unknown' = 'static') {
  const reasons: HandbookReason[] = []
  const needs = pkg.requirements && Object.hasOwn(pkg.requirements, playbook) ? pkg.requirements[playbook] : undefined
  function check(path: string, label: string) {
    try { readMethodResource(pkg, path) }
    catch { reasons.push(`无法读取${label} ${path}`) }
  }
  check(playbook, '手册')
  if (!needs) reasons.push('未记录手册要求')
  if (needs?.worker) check(needs.worker, '工作者约定')
  for (const path of needs?.files ?? []) check(path, '资源')
  for (const path of needs?.executables ?? []) {
    try {
      readMethodResource(pkg, path)
      const script = join(pkg.root, path)
      if (directRun !== 'static' && !(lstatSync(script).mode & 0o111)) {
        reasons.push(`脚本 ${path} 无执行位`)
        continue
      }
      accessSync(script, constants.X_OK)
      if (directRun === 'denied') reasons.push(`脚本 ${path} 已封存，当前 Pi 沙盒不能直接运行`)
      if (directRun === 'unknown') reasons.push(`脚本 ${path} 已封存，当前平台的 Pi 沙盒尚未核实直接运行能力`)
    } catch {
      if (directRun === 'static') reasons.push(`缺少可执行脚本 ${path}`)
      else if (!pkg[manifest].has(path)) reasons.push(`缺少脚本 ${path}`)
      else reasons.push(`无法核实脚本 ${path}`)
    }
  }
  for (const kind of ['dependencies', 'roles'] as const) {
    for (const [name, expected] of Object.entries(needs?.[kind] ?? {})) {
      const values = available[kind]
      const actual = values && Object.hasOwn(values, name) ? values[name] : undefined
      if (actual !== expected) reasons.push({ kind, name, expected, ...(actual !== undefined && { actual }) })
    }
  }
  const blockers = reasons.map(reason => {
    if (typeof reason === 'string') return `${playbook} ${reason}`
    const label = reason.kind === 'roles' ? '角色模型' : '依赖'
    const status = reason.actual === undefined ? '（未核实）' : `，实际 ${reason.actual}`
    return `${playbook} 需要${label} ${reason.name} ${reason.expected}${status}`
  })
  return { book: playbook, reasons, blockers }
}

export function methodBlockers(pkg: MethodPackage, playbook: string, available: MethodEnvironment): string[] {
  return checkHandbook(pkg, playbook, available).blockers
}

function fingerprint(mode: number, bytes: Buffer) {
  return `${mode}:${createHash('sha256').update(bytes).digest('hex')}`
}

const privateNames = new Set(['.pi', '.git', '.env', '.env.local', '.npmrc', 'settings.json', 'auth.json', 'models.json'])

const sourcesSchema = Type.Array(Type.Omit(originSchema, ['kind'], { additionalProperties: false }), { minItems: 1 })

export function readMethodSources(root: string, manifestPath: string): MethodSource[] {
  for (const path of [root, manifestPath]) {
    if (path.split(sep).some(part => privateNames.has(part.toLowerCase()))) throw Error('不能从本机配置导入方法')
  }
  const entries: unknown = JSON.parse(file(manifestPath).toString())
  if (!Value.Check(sourcesSchema, entries)) throw Error('来源清单必须是非空数组，条目只含 source、version、entry 和可选的 requirements')
  return entries.map(entry => ({ ...entry, kind: 'directory', root }))
}

function snapshot(root: string, origin: string, copy?: string): Snapshot {
  const files = new Map<string, string>()
  const hash = createHash('sha256').update(origin)
  function visit(path: string) {
    const from = join(root, path)
    const stat = lstatSync(from)
    const dest = copy && join(copy, path)
    // Windows exposes the read-only attribute but no POSIX execute bits.
    const mode = stat.isDirectory() && process.platform !== 'win32' ? 0o555 : 0o444 | (stat.mode & 0o111)
    if (!copy && (stat.mode & 0o7777) !== mode) throw Error(`方法资源不是只读原件：${path}`)
    if (stat.isDirectory()) {
      hash.update(JSON.stringify([path, 'dir']))
      if (dest) mkdirSync(dest)
      const children = readdirSync(from).sort()
      const config = children.find(child => privateNames.has(child.toLowerCase()))
      if (config) throw Error(`方法包不能包含本机配置：${join(path, config)}`)
      for (const child of children) visit(posix.join(path, child))
      if (dest) chmodSync(dest, 0o555)
    } else {
      const bytes = file(from)
      const digest = fingerprint(mode, bytes)
      files.set(path, digest)
      hash.update(JSON.stringify([path, digest]))
      if (dest) {
        writeFileSync(dest, bytes, { flag: 'wx' })
        chmodSync(dest, mode)
      }
    }
  }
  visit('')
  return { revision: hash.digest('hex'), [manifest]: files }
}

function discover(root: string, origin: Origin, pin: Snapshot): MethodPackage {
  const { skills: found } = loadSkillsFromDir({ dir: root, source: 'path' })
  const names = new Map<string, string>()
  const skills = found.map(({ name, filePath, disableModelInvocation }) => {
    const entry = relative(root, filePath).split(sep).join('/')
    if (names.has(name)) throw Error(`同名技能 ${name}：${names.get(name)}、${entry}`)
    names.set(name, entry)
    return Object.freeze({ name, entry, disableModelInvocation })
  })
  const selected = skills.find(skill => skill.entry === origin.entry)
  if (!selected) throw Error(`Pi 未发现方法入口：${origin.entry}`)
  return Object.freeze({ ...origin, ...selected, ...pin, root, skills: Object.freeze(skills) })
}

export function openMethodPackage(store: string, revision: string): MethodPackage {
  if (!/^[a-f0-9]{64}$/.test(revision)) throw Error('方法修订无效')
  const dir = directory(join(directory(store), revision))
  const root = directory(join(dir, 'package'))
  const origin = file(join(dir, 'origin.json')).toString()
  const pin = snapshot(root, origin)
  if (pin.revision !== revision) throw Error(`方法修订不符：${revision}`)
  return discover(root, parseOrigin(origin), pin)
}

function prepareStore(store: string, from?: string) {
  if (!isAbsolute(store)) throw Error('方法包存储路径必须为绝对路径')
  let ancestor = resolve(store)
  while (!existsSync(ancestor)) ancestor = dirname(ancestor)
  const to = join(directory(ancestor), relative(ancestor, store))
  if (to === sep || from && (from === sep || from === to || from.startsWith(to + sep) || to.startsWith(from + sep))) {
    throw Error('方法包目录和存储重叠')
  }
  mkdirSync(to, { recursive: true, mode: 0o700 })
  return to
}

export function pinMethodPackage(store: string, input: MethodSource): MethodPackage {
  const { kind, source, version } = input
  const entry = kind === 'directory' ? input.entry : 'SKILL.md'
  const json = JSON.stringify({ kind, source, version, entry, requirements: input.requirements }, (key, value) => {
    if (!key || !value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map(name => [name, value[name]]))
  })
  const origin = parseOrigin(json)
  const from = kind === 'directory' ? directory(input.root) : undefined
  const to = prepareStore(store, from)
  const stage = mkdtempSync(join(to, '.pin-'))
  const target = join(stage, 'package')
  try {
    if (kind === 'single') {
      mkdirSync(target)
      const path = join(target, entry)
      writeFileSync(path, input.markdown)
      chmodSync(path, 0o444)
      chmodSync(target, 0o555)
    }
    const pin = from ? snapshot(from, json, target) : snapshot(target, json)
    const pkg = discover(target, origin, pin)
    writeFileSync(join(stage, 'origin.json'), json, { mode: 0o400 })
    chmodSync(stage, 0o500)
    const dir = join(to, pin.revision)
    try { renameSync(stage, dir) }
    catch (error) {
      if (!existsSync(dir)) throw error
      return openMethodPackage(store, pin.revision)
    }
    return Object.freeze({ ...pkg, root: join(dir, 'package') })
  } finally {
    if (existsSync(stage)) {
      chmodSync(stage, 0o700)
      for (const item of readdirSync(stage, { recursive: true, withFileTypes: true })) {
        if (item.isDirectory()) chmodSync(join(item.parentPath, item.name), 0o700)
      }
      rmSync(stage, { recursive: true })
    }
  }
}
