import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { sourceFiles } from './source-files.ts'
import { checkoutRevision, historyPath, snapshotRevision } from './versions.ts'
import type { Revision } from './model.ts'

const exec = promisify(execFile)
const options = { cwd: '/', timeout: 30000, env: {
  PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '',
} }

// Node's COPYFILE_FICLONE_FORCE returns ENOSYS on Darwin. Call clonefile(2)
// directly via the Command Line Tools Python; never fall back to a byte copy.
const clone = `import ctypes, os, sys
lib = ctypes.CDLL(None, use_errno=True)
if lib.clonefile(os.fsencode(sys.argv[1]), os.fsencode(sys.argv[2]), 1):
    err = ctypes.get_errno()
    raise OSError(err, os.strerror(err))`

function privateGit(store: string, temp: string) {
  const work = join(temp, 'work')
  const git = async (...args: string[]) => (await git.bytes(...args)).toString()
  git.bytes = async (...args: string[]) => (await exec('/usr/bin/git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false',
    '--git-dir=' + store, '--work-tree=' + work, ...args,
  ], { ...options, cwd: work, env: { ...options.env, GIT_INDEX_FILE: join(temp, 'index') }, encoding: 'buffer', maxBuffer: 128 << 20 })).stdout
  return git
}

const discard = (path: string) => rm(path, { recursive: true, force: true })

async function materialize(dir: string, store: string, project: string, prior?: Revision, excludes?: string) {
  const seed = await mkdtemp(join(dir, 'apfs-'))
  const source = join(seed, 'work')
  try {
    await mkdir(source)
    const git = privateGit(store, seed)
    if (!prior) await exec('/usr/bin/git', ['init', '--bare', '--template=', '-q', store], options)
    // info/attributes overrides project rules on both add and checkout, including
    // histories from forkHistory. Publish atomically across parallel checkouts.
    const info = join(store, 'info')
    await mkdir(info, { recursive: true })
    if (await realpath(info) !== info) throw Error('代码历史库属性路径已变化')
    const attributes = join(seed, 'attributes')
    await writeFile(attributes, '* -text -eol -crlf -filter -ident -working-tree-encoding\n')
    await rename(attributes, join(info, 'attributes'))
    if (prior) {
      await checkoutRevision(git, prior)
      return { seed, source, base: prior.base, tree: prior.tree }
    }
    for await (const { name, data, mode } of sourceFiles(await realpath(project), dir, excludes)) {
      const path = join(source, name)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, data, { mode, flag: 'wx' })
    }
    await git('add', '--force', '.')
    const base = (await git('write-tree')).trim()
    await git('update-ref', 'refs/snapshots/base', base)
    return { seed, source, base, tree: base }
  } catch (error) {
    await discard(seed)
    throw error
  }
}

function storageFailure(error: unknown): never {
  throw Error(`APFS 存储失败：${error instanceof Error ? error.message : error}`, { cause: error })
}

// Reserve before awaiting checkout: concurrent opens share the in-flight tree.
const active = new Map<string, { ready: ReturnType<typeof materialize>; users: number }>()
export type MacOpen = [dir: string, id: string, project: string, prior?: Revision, excludes?: string]
async function acquire(...[dir, id, project, prior, excludes]: MacOpen) {
  if (process.platform !== 'darwin') throw Error('需要 macOS 的 APFS 卷')
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id)) throw Error('执行标识无效')
  if (prior && !/^[\da-f]{40}$/.test(prior.tree)) throw Error('接续版本标识无效')
  dir = await realpath(dir)
  await exec('/bin/df', ['-T', 'apfs', dir], options)
  const root = prior?.root ?? id
  const store = prior ? await historyPath(dir, root) : join(dir, 'development', root)
  if (!prior) {
    await mkdir(dirname(store), { recursive: true })
    if (await realpath(dirname(store)) !== dirname(store)) throw Error('代码历史库路径已变化')
    await mkdir(store, { mode: 0o700 })
  }
  let key = prior ? store + ':' + prior.tree : store
  let entry = active.get(key)
  if (!entry) {
    entry = { ready: materialize(dir, store, project, prior, excludes), users: 0 }
    active.set(key, entry)
  }
  entry.users++
  const release = async () => {
    if (--entry.users) return
    active.delete(key)
    const seed = await entry.ready.catch(() => undefined)
    if (seed) await discard(seed.seed)
  }
  try {
    const { base, tree, source } = await entry.ready
    if (!prior) {
      active.delete(key)
      key = store + ':' + tree
      active.set(key, entry)
    } else if (prior.base !== base) throw Error('历史库的基准不匹配')
    return { dir, store, root, base, tree, source, release }
  } catch (error) {
    await release()
    if (!prior) await discard(store)
    throw error
  }
}

// Hold a baseline without a writable copy (e.g. to measure preparation separately).
export async function prepareApfsStorage(dir: string, id: string, project: string) {
  const { root, base, tree, release } = await acquire(dir, id, project).catch(storageFailure)
  const revision: Revision = { root, base, tree, files: [], patch: '' }
  let closing: Promise<void> | undefined
  return { revision, close: () => closing ??= release() }
}

// Storage only. The caller must provide isolation before exposing work to tools.
export async function openApfsStorage(...args: MacOpen) {
  const [, id, , prior] = args
  const lease = await acquire(...args).catch(storageFailure)
  const { store, root, base, tree, source, release } = lease
  let temp: string | undefined
  let closing: Promise<void> | undefined
  const close = () => closing ??= (temp ? discard(temp) : Promise.resolve()).finally(release)
  // Only the exclusive creator owns an unpublished history. Never roll back a prior.
  const rollback = async () => {
    await close()
    if (!prior) await discard(store)
  }
  try {
    temp = await mkdtemp(join(lease.dir, 'apfs-'))
    const work = join(temp, 'work')
    await exec('/usr/bin/python3', ['-I', '-S', '-c', clone, source, work], options)
    const git = privateGit(store, temp)
    await git('read-tree', tree)
    return { work, git, base, snapshot: () => snapshotRevision(git, id, root, base), close, rollback }
  } catch (error) {
    await rollback()
    storageFailure(error)
  }
}
