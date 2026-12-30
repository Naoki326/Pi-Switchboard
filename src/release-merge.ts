import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Revision } from './model.ts'
import type { MergeDraft } from './development.ts'

export class MergeConflict extends Error {
  draft: MergeDraft
  paths: string[]
  constructor(paths: string[], draft: MergeDraft) {
    super('合并冲突：' + paths.join('、'))
    this.paths = paths
    this.draft = draft
  }
}

export function unresolved(data: Buffer) {
  return !data.includes(0) && /^(?:<{7} SWITCHBOARD_CURRENT|\|{7} SWITCHBOARD_BASE|>{7} SWITCHBOARD_DELIVERY)\r?$/m.test(data.toString())
}

type File = { data: Buffer; mode: number }
type Source = Map<string, File>
type Change = { name: string; before?: File; after?: File }

// Match the exclusions in development.sourceFiles, including at nested levels.
const privateName = /^(\.switchboard|\.scratch|\.pi|\.ssh|\.git|\.env(?:\..*)?|\.npmrc|auth\.json|.+\.(pem|key|pfx))$/i
const windows = process.platform === 'win32'

function safePart(part: string) {
  if (!part || /[\\/:\0]|[. ]$/.test(part) || /^(?:git~\d+|\.git)$/i.test(part) ||
      windows && /[<>"|?*\x01-\x1f]|~\d+(?:\.|$)|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) {
    throw Error(`不安全的发布路径：${part}`)
  }
}

function inside(root: string, path: string) {
  const name = relative(root, path)
  return !isAbsolute(name) && name !== '..' && !name.startsWith('..' + sep)
}

function directory(path: string) {
  if (!fs.lstatSync(path).isDirectory() || fs.realpathSync.native(path) !== resolve(path)) throw Error(`目录包含链接：${path}`)
}

// Never follow a link, including an ignored/dangling link above a new file.
function read(root: string, name: string): File | undefined {
  let path = root
  const file = join(root, name)
  for (const part of name.split('/')) {
    path = join(path, part)
    const stat = fs.lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return undefined
    if (path === file ? !stat.isFile() : !stat.isDirectory()) throw Error(`发布路径冲突或包含链接：${name}`)
    if (windows && fs.realpathSync.native(path) !== path) throw Error(`发布路径别名：${name}`)
    if (path === file) return { data: fs.readFileSync(path), mode: stat.mode & 0o777 }
  }
}

function equal(a?: File, b?: File) {
  return a === b || !!a && !!b && a.mode === b.mode && a.data.equals(b.data)
}

function records(bytes: Buffer) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  return text.split('\0').filter(Boolean)
}

export async function prepareMerge(project: string, dir: string, revision: Revision, stage?: string) {
  if (stage && !isAbsolute(stage)) throw Error('发布暂存目录必须是绝对路径')
  project = resolve(project)
  dir = resolve(dir)
  const destination = stage && resolve(stage)
  for (const path of [project, dir]) directory(path)
  if (inside(dir, project)) throw Error('不能把 Switchboard 数据目录用作项目')
  safePart(revision.root)
  const store = join(dir, 'development', revision.root)
  directory(store)
  for (const id of [revision.base, revision.tree]) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)) throw Error('无效的发布版本')
  }

  // ls-files must see *all* working files as untracked. Never refresh or even
  // read the project's index. No checkout, add, attributes filters or drivers.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  env.GIT_INDEX_FILE = join(dir, crypto.randomUUID())
  env.GIT_NO_REPLACE_OBJECTS = '1'
  env.GIT_NO_LAZY_FETCH = '1'
  function git(args: string[], input = '', work = false) {
    const repo = work && fs.existsSync(join(project, '.git')) ? join(project, '.git') : store
    const cwd = work ? project : dir
    const command = ['-C', cwd, '--git-dir=' + repo, '--work-tree=' + cwd,
      '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=' + env.GIT_INDEX_FILE, ...args]
    return new Promise<Buffer>((ok, fail) => {
      const child = execFile('git', command, { cwd: dir, env, encoding: 'buffer', maxBuffer: Infinity }, (error, stdout) => {
        if (error && !(args[0] === 'check-ignore' && error.code === 1)) {
          if (args[0] === 'merge-file' && typeof error.code === 'number' && error.code > 0 && error.code <= 127) {
            fail(Object.assign(error, { markers: stdout }))
          } else fail(error)
        }
        else ok(stdout)
      })
      child.stdin!.on('error', fail).end(input)
    })
  }
  function excluded(name: string) {
    const file = join(project, name)
    return name.split('/').some(part => privateName.test(part)) || inside(dir, file) || (destination && inside(destination, file))
  }
  async function snapshot(): Promise<Source> {
    const names = records(await git(['ls-files', '--others', '--exclude-standard', '-z'], '', true))
    directory(project)
    const source: Source = new Map()
    for (const name of names) {
      if (excluded(name)) continue
      name.split('/').forEach(safePart)
      const file = read(project, name)
      if (file) source.set(name, file)
    }
    return source
  }

  // The report's files and patch are display data. Derive both paths and bytes
  // from the two full trees, reading only changed blobs (including binary ones).
  // An imported project may have started from an unpublished predecessor.
  // Only the host can pin its original common ancestor in the private store.
  const ancestor = (await git(['for-each-ref', '--format=%(objectname)', 'refs/snapshots/publish-base'])).toString().trim()
  const raw = records(await git(['diff-tree', '--raw', '-r', '-z', '--no-abbrev', '--no-renames',
    '--no-ext-diff', '--no-textconv', ancestor || revision.base, revision.tree]))
  const delta = []
  const ids = new Set<string>()
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i + 1]
    name.split('/').forEach(safePart)
    if (excluded(name)) throw Error(`禁止发布私有文件：${name}`)
    const [oldMode, newMode, oldId, newId] = raw[i].slice(1).split(' ')
    for (const mode of [oldMode, newMode]) {
      if (!['000000', '100644', '100755'].includes(mode)) throw Error(`禁止发布链接或子模块：${name}`)
    }
    if (oldMode !== '000000') ids.add(oldId)
    if (newMode !== '000000') ids.add(newId)
    delta.push({ name, oldId, newId, oldMode, newMode })
  }
  const paths = delta.map(d => d.name + '\0').join('')
  async function checkIgnored() {
    if (!paths) return
    const ignored = records(await git(['check-ignore', '--no-index', '-z', '--stdin'], paths, true))
    if (ignored.length) throw Error(`禁止发布忽略项：${ignored[0]}`)
  }
  await checkIgnored()
  const blobs = new Map<string, Buffer>()
  if (ids.size) {
    const bytes = await git(['cat-file', '--batch'], [...ids].join('\n') + '\n')
    let at = 0
    for (const id of ids) {
      const end = bytes.indexOf(10, at)
      const [hash, type, size] = bytes.toString('ascii', at, end).split(' ')
      if (hash !== id || type !== 'blob') throw Error(`发布对象缺失：${id}`)
      const next = end + 1 + Number(size)
      if (bytes[next] !== 10) throw Error(`发布对象不完整：${id}`)
      blobs.set(id, bytes.subarray(end + 1, next))
      at = next + 1
    }
  }

  const conflicts: string[] = []
  async function mergeText(name: string, ours: Buffer, base: Buffer, theirs: Buffer) {
    const inputs = [ours, base, theirs]
    if (inputs.some(data => data.includes(0))) throw Error(`二进制文件冲突：${name}`)
    const temp = fs.mkdtempSync(join(dir, 'merge-'))
    try {
      const files = inputs.map((data, i) => {
        const path = join(temp, String(i))
        fs.writeFileSync(path, data)
        return path
      })
      return await git(['merge-file', '-p', '--diff3', '-L', 'SWITCHBOARD_CURRENT', '-L', 'SWITCHBOARD_BASE',
        '-L', 'SWITCHBOARD_DELIVERY', ...files])
    } catch (cause) {
      const markers = (cause as { markers?: Buffer }).markers
      if (!markers || !unresolved(markers)) throw cause
      conflicts.push(name)
      return markers
    } finally {
      fs.rmSync(temp, { recursive: true })
    }
  }

  // Host-reviewed integrations live outside the checkout and worker sandbox.
  // Bind to both trees, file path and exact local bytes (absent != empty).
  // A later edit must go through normal merge/conflict detection again.
  function reviewed(name: string, local?: File) {
    const key = createHash('sha256').update(name)
    if (local) key.update('\0').update(local.data)
    return read(dir, `resolutions/${ancestor || revision.base}/${revision.tree}/${key.digest('hex')}`)?.data
  }

  const original = await snapshot()
  const merged = new Map(original)
  const changes: Change[] = []
  for (const { name, oldId, newId, oldMode, newMode } of delta) {
    const base = blobs.get(oldId)
    const theirs = blobs.get(newId)
    if (theirs && unresolved(theirs)) throw Error('仍有未解决的合并标记：' + name)
    const before = original.get(name)
    if (!before && read(project, name)) throw Error(`发布路径冲突：${name}`)
    let after: File | undefined
    if (!theirs) {
      if (!before) continue
      if (!base?.equals(before.data) || !windows && !!(before.mode & 0o111) !== (oldMode === '100755')) {
        throw Error(`删除冲突：${name}`)
      }
    } else {
      const resolved = reviewed(name, before)
      let data = resolved ?? theirs
      let mode = windows ? 0o666 : newMode === '100755' ? 0o755 : 0o644
      if (!before) {
        if (base) throw Error(`删除冲突：${name}`)
      } else {
        if (!resolved && !base && !before.data.equals(theirs)) {
          data = await mergeText(name, before.data, Buffer.alloc(0), theirs)
        }
        if (!resolved && base && !before.data.equals(base) && !before.data.equals(theirs)) {
          data = base.equals(theirs) ? before.data : await mergeText(name, before.data, base, theirs)
        }
        if (windows || oldMode === newMode || !base) mode = before.mode
      }
      after = { data, mode }
    }
    if (equal(before, after)) continue
    changes.push({ name, before, after })
    if (after) merged.set(name, after)
    else merged.delete(name)
  }
  // Never expose apply() or write a publishable stage for a conflicted tree.
  if (conflicts.length) throw new MergeConflict(conflicts, { original, changes })
  if (destination) {
    directory(destination)
    if (fs.readdirSync(destination).length) throw Error('发布暂存目录必须为空')
    for (const [name, file] of merged) {
      const path = join(destination, name)
      fs.mkdirSync(dirname(path), { recursive: true })
      fs.writeFileSync(path, file.data, { flag: 'wx', mode: file.mode })
    }
  }

  const journal = transaction(project, changes, async () => {
    directory(project)
    await checkIgnored()
    const now = await snapshot()
    for (const name of new Set([...original.keys(), ...now.keys()])) {
      if (!equal(original.get(name), now.get(name))) throw Error(`预检后源码已变化：${name}`)
    }
  })
  return { ...journal, original, merged }
}

// Keep the undo journal in the caller's process, never in the staged source.
function transaction(project: string, changes: Change[], recheck: () => Promise<void>) {
  const written = new Map<Change, bigint | undefined>()
  const created = new Map<string, bigint>()
  function inode(path: string) {
    return fs.lstatSync(path, { bigint: true }).ino
  }
  function replace(change: Change, undo: boolean) {
    const { name, before, after } = change
    const [expected, next] = undo ? [after, before] : [before, after]
    const path = join(project, name)
    function check() {
      directory(project)
      if (!equal(read(project, name), expected) || undo && expected && inode(path) !== written.get(change)) {
        throw Error(`发布期间文件已变化：${name}`)
      }
    }
    function record(id?: bigint) {
      if (undo) written.delete(change)
      else written.set(change, id)
    }
    check()
    if (!next) {
      fs.unlinkSync(path)
      return record()
    }
    let parent = project
    for (const part of name.split('/').slice(0, -1)) {
      parent = join(parent, part)
      if (!fs.existsSync(parent)) {
        fs.mkdirSync(parent)
        if (!undo) created.set(parent, inode(parent))
      }
    }
    // Write completely before replacing, including on disk-full errors. Link
    // new files exclusively so a concurrent creation can never be overwritten.
    const temp = join(parent, '.merge-' + crypto.randomUUID())
    const fd = fs.openSync(temp, 'wx', next.mode)
    try {
      try {
        fs.writeFileSync(fd, next.data)
        if (!windows) fs.fchmodSync(fd, next.mode)
      } finally { fs.closeSync(fd) }
      const id = inode(temp)
      check()
      if (expected) fs.renameSync(temp, path)
      else fs.linkSync(temp, path)
      record(id)
    } finally {
      fs.rmSync(temp, { force: true })
    }
  }
  async function apply() {
    await recheck()
    for (const change of changes) replace(change, false)
  }
  async function rollback() {
    const errors = []
    for (const change of [...written.keys()].reverse()) {
      try { replace(change, true) }
      catch (error) { errors.push(error) }
    }
    for (const [path, id] of [...created].reverse()) {
      try {
        directory(path)
        if (inode(path) === id) fs.rmdirSync(path)
      } catch (error) {
        if (!['ENOTEMPTY', 'ENOENT'].includes((error as NodeJS.ErrnoException).code!)) errors.push(error)
      }
      created.delete(path)
    }
    if (errors.length) throw new AggregateError(errors, `未完全回滚：${errors.join('；')}`)
  }
  return { files: changes.map(change => change.name), check: recheck, apply, rollback }
}
