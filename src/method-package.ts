import { createHash } from 'node:crypto'
import {
  chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { loadSkillsFromDir } from '@earendil-works/pi-coding-agent'

type Provenance = { source: string; version: string }
export type MethodSource = Provenance & (
  | { kind: 'directory'; root: string; entry: string }
  | { kind: 'single'; markdown: string }
)
type Origin = Provenance & { kind: MethodSource['kind']; entry: string }
type Skill = { name: string; entry: string; disableModelInvocation: boolean }
const manifest = Symbol('method files')
type Snapshot = { revision: string; [manifest]: ReadonlyMap<string, string> }
export type MethodPackage = Origin & Skill & Snapshot & { root: string; skills: Skill[] }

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

function fingerprint(mode: number, bytes: Buffer) {
  return `${mode}:${createHash('sha256').update(bytes).digest('hex')}`
}

function snapshot(root: string, origin: string, copy?: string): Snapshot {
  const files = new Map<string, string>()
  const hash = createHash('sha256').update(origin)
  function visit(path: string) {
    const from = join(root, path)
    const stat = lstatSync(from)
    const dest = copy && join(copy, path)
    const mode = stat.isDirectory() ? 0o555 : 0o444 | (stat.mode & 0o111)
    if (!copy && (stat.mode & 0o7777) !== mode) throw Error(`方法资源不是只读原件：${path}`)
    if (stat.isDirectory()) {
      hash.update(JSON.stringify([path, 'dir']))
      if (dest) mkdirSync(dest)
      for (const child of readdirSync(from).sort()) visit(join(path, child))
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
    const entry = relative(root, filePath)
    if (names.has(name)) throw Error(`同名技能 ${name}：${names.get(name)}、${entry}`)
    names.set(name, entry)
    return { name, entry, disableModelInvocation }
  })
  const selected = skills.find(skill => skill.entry === origin.entry)
  if (!selected) throw Error(`Pi 未发现方法入口：${origin.entry}`)
  return { ...origin, ...selected, ...pin, root, skills }
}

export function openMethodPackage(store: string, revision: string): MethodPackage {
  if (!/^[a-f0-9]{64}$/.test(revision)) throw Error('方法修订无效')
  const dir = directory(join(directory(store), revision))
  const root = directory(join(dir, 'package'))
  const origin = file(join(dir, 'origin.json')).toString()
  const pin = snapshot(root, origin)
  if (pin.revision !== revision) throw Error(`方法修订不符：${revision}`)
  return discover(root, JSON.parse(origin), pin)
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
  if (!source?.trim() || !version?.trim()) throw Error('方法包需要明确来源和版本')
  const entry = kind === 'directory' ? resourcePath(input.entry) : 'SKILL.md'
  const from = kind === 'directory' ? directory(input.root) : undefined
  const to = prepareStore(store, from)
  const stage = mkdtempSync(join(to, '.pin-'))
  const target = join(stage, 'package')
  try {
    const origin = { kind, source, version, entry }
    const json = JSON.stringify(origin)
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
    return { ...pkg, root: join(dir, 'package') }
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
