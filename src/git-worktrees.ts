import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Refusal, reject, type Git, type Worktree } from './git-workbench.ts'

const invalid = '工作树不属于当前项目、关联已变化或目录不可用，请刷新后核对'
const dirty = '请先处理工作树中的改动、未跟踪或已忽略的文件和未完成的 Git 操作'
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false, bigint: true })
const native = (path: string) => sep === '\\' ? path.replaceAll('/', sep) : path
const absolute = (path: string) => sep === '\\' ? /^[a-z]:[/\\]/i.test(path) : isAbsolute(path)

function identity(path: string, directory: boolean) {
  const info = stat(path)
  if (!info || !(directory ? info.isDirectory() : info.isFile()) || realpathSync.native(path) !== path) reject(invalid)
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`
}

// Only accept Git's direct absolute or relative links. Normalizing a link/../
// component first could verify a different target from the one Git follows.
function pointer(file: string, prefix = '') {
  const text = readFileSync(file, 'utf8').replace(/\r?\n$/, '')
  if (!text.startsWith(prefix)) reject(invalid)
  const value = native(text.slice(prefix.length)), base = dirname(file)
  const target = resolve(base, value)
  if (value !== target && value !== relative(base, target)) reject(invalid)
  return target
}

function linked(root: string, path: string) {
  try {
    const common = join(root, '.git'), registry = join(common, 'worktrees'), file = join(path, '.git')
    const key = [path, identity(path, true), identity(file, false), identity(registry, true)]
    const dir = pointer(file, 'gitdir: ')
    if (dirname(dir) !== registry) reject(invalid)
    const back = join(dir, 'gitdir'), shared = join(dir, 'commondir')
    key.push(dir, identity(dir, true), identity(back, false), identity(shared, false))
    if (pointer(back) !== file || pointer(shared) !== common) reject(invalid)
    if (!stat(join(dir, 'HEAD'))?.isFile()) reject(invalid)
    for (const name of ['index', 'logs', 'logs/HEAD', 'refs', 'config.worktree']) {
      if (stat(join(dir, name))?.isSymbolicLink()) reject(invalid)
    }
    return { path, dir, key: JSON.stringify(key) }
  } catch { reject(invalid) }
}

function registry(root: string) {
  const path = join(root, '.git', 'worktrees')
  if (stat(path)) identity(path, true)
}

async function entries(root: string, git: Git): Promise<Worktree[]> {
  registry(root)
  const output = await git(['worktree', 'list', '--porcelain', '-z'], invalid)
  const trees = output.split('\0\0').filter(Boolean).map(record => {
    const fields = record.split('\0')
    const value = (prefix: string) => fields.find(f => f.startsWith(prefix))?.slice(prefix.length)
    const path = native(value('worktree ') ?? ''), head = value('HEAD ')
    return { path, head: head && oid.test(head) && !/^0+$/.test(head) ? head : null,
      branch: value('branch refs/heads/') ?? null, changes: null,
      ...(fields.some(f => f === 'locked' || f.startsWith('locked ')) && { locked: true }),
      ...(fields.some(f => f.startsWith('prunable ')) && { unavailable: true }) }
  })
  if (trees[0]?.path !== root) reject(invalid)
  return trees
}

function selection(root: string, trees: Worktree[], path: string) {
  const target = native(path)
  const matches = trees.filter(t => t.path === target)
  const tree = matches[0]
  if (matches.length !== 1 || tree.path === root || !absolute(tree.path) || tree.unavailable) reject(invalid)
  return { tree, selected: linked(root, tree.path) }
}

function fingerprint(selected: ReturnType<typeof linked>, tree: Worktree) {
  return createHash('sha256').update(JSON.stringify([selected.key, tree.branch, tree.head])).digest('hex')
}

export async function listWorktrees(root: string, git: Git, changes: (path: string, dir?: string) => Promise<number>): Promise<Worktree[]> {
  const trees = await entries(root, git)
  for (const tree of trees) {
    try {
      const link = tree === trees[0] ? undefined : selection(root, trees, tree.path).selected
      if (link) tree.identity = fingerprint(link, tree)
      tree.changes = await changes(tree.path, link?.dir)
    } catch { tree.unavailable = true }
  }
  return trees
}

export async function selectWorktree(root: string, git: Git, path: string): Promise<{ path: string; dir: string; key: string }> {
  return selection(root, await entries(root, git), path).selected
}

// The supplied command inherits the main GIT_DIR. -C alone would still use
// its HEAD/index. includeIf (gitdir/onbranch) can change the effective config.
async function worktreeGit(root: string, git: Git, { path, dir, key }: ReturnType<typeof linked>): Promise<Git> {
  const run: Git = (args, failure, input) => {
    if (linked(root, path).key !== key) reject(invalid)
    return git(['-C', path, '--git-dir=' + dir, '--work-tree=' + path, ...args], failure, input)
  }
  async function filters(command: Git) {
    const parts = (await command(['config', '--null', '--show-scope', '--list'], invalid)).split('\0')
    const values = new Map<string, string>()
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const entry = parts[i + 1], name = entry.split('\n', 1)[0]
      if (/^core\.worktree$|^extensions\.(partialclone|worktreeconfig)$/.test(name)) reject(invalid)
      if (!/^filter\..*\.(process|clean|smudge)$/.test(name)) continue
      if (parts[i] === 'local' || parts[i] === 'worktree') reject('不支持仓库自定义的文件过滤命令')
      values.set(name, entry)
    }
    return values
  }
  const active = await filters(run)
  if (active.size) {
    const main = await filters(git)
    for (const [name, entry] of active) if (main.get(name) !== entry) reject('工作树引入了新的文件过滤命令')
  }
  return run
}

function destination(path: string) {
  if (!absolute(path) || path.includes('\0')) reject('请填写本机绝对路径')
  const target = resolve(path)
  if (target.split(sep).some(part => part.toLowerCase() === '.git')) reject('工作树不能放在 Git 管理目录内')
  let parent = target
  while (!stat(parent)) {
    if (dirname(parent) === parent) reject(invalid)
    parent = dirname(parent)
  }
  const real = realpathSync.native(parent)
  if (!stat(parent)?.isDirectory() || relative(real, parent) !== '') reject('工作树路径不能经过链接或文件')
  if (parent === target && readdirSync(target).length) reject('工作树目标目录必须为空')
  return join(real, relative(parent, target))
}

// Git can follow even a dangling symbolic ref when creating a branch. Such a
// ref is absent from ls-remote, so check local file-backed refs on disk too.
export function directRef(dir: string, ref: string) {
  for (const name of [ref, 'logs/' + ref]) {
    const file = join(dir, name)
    let path = dir
    for (const part of name.split('/')) {
      path = join(path, part)
      const info = stat(path)
      if (!info) break
      if (info.isSymbolicLink()) reject('引用路径不能包含符号链接')
      if (path !== file) continue
      if (!info.isFile()) reject('引用路径不是普通文件')
      if (name === ref && (info.size > 128 || !oid.test(readFileSync(path, 'utf8').replace(/\r?\n$/, '')))) {
        reject('不支持符号引用或不明确的目标分支')
      }
    }
  }
}

export async function addWorktree(root: string, git: Git, branch: string, path: string, start: string): Promise<{ path: string }> {
  const ref = 'refs/heads/' + branch
  const refs = await git(['for-each-ref', '--format=%(refname)', ref])
  const existing = refs.split(/\r?\n/).includes(ref)
  const options = existing ? [] : ['--no-track', '-b', branch]
  const target = destination(path)
  registry(root)
  directRef(join(root, '.git'), ref)
  await git(['worktree', 'add', '--no-checkout', ...options, '--', target, existing ? branch : start],
    '无法创建工作树，请核对目标目录和分支占用情况')
  try {
    const { tree, selected } = selection(root, await entries(root, git), target)
    if (tree.branch !== branch || (!existing && tree.head !== start)) reject(invalid)
    const run = await worktreeGit(root, git, selected)
    // A one-way merge populates the index without overwriting competing files.
    await run(['read-tree', '--no-recurse-submodules', '-m', '-u', 'HEAD'], '请核对目录及配置')
    return { path: selected.path }
  } catch (error) {
    // The directory may already contain user files. Never force-remove it on failure.
    reject('工作树已登记，但未完成检出。请刷新并在本机核对。' + (error instanceof Refusal ? error.message : ''))
  }
}

export async function removeWorktree(root: string, git: Git, path: string, head: string, expectedIdentity?: string): Promise<void> {
  async function current() {
    const result = selection(root, await entries(root, git), path)
    if (expectedIdentity !== undefined && fingerprint(result.selected, result.tree) !== expectedIdentity) reject(invalid)
    if (result.tree.locked) reject('工作树已锁定')
    if (!result.tree.head || result.tree.head !== head) reject('工作树提交已变化，请刷新后核对')
    return result
  }
  const { selected, tree } = await current()
  const run = await worktreeGit(root, git, selected)
  // status can hide assume-unchanged/skip-worktree files and even local
  // files inside an uninitialized gitlink that worktree remove would delete.
  const index = await run(['ls-files', '-v', '--stage', '-z'])
  for (const entry of index.split('\0')) {
    if (!entry) continue
    if (!entry.startsWith('H ')) reject(dirty)
    if (entry.startsWith('H 160000 ')) {
      const submodule = join(selected.path, entry.slice(entry.indexOf('\t') + 1))
      const info = stat(submodule)
      if (info && (!info.isDirectory() || readdirSync(submodule).length)) reject(dirty)
    }
  }
  if (await run(['-c', 'core.untrackedCache=false', 'status', '--porcelain=v1', '-z',
    '--ignored', '--untracked-files=all', '--ignore-submodules=dirty'])) reject(dirty)
  const latest = await current()
  if (selected.key !== latest.selected.key || tree.branch !== latest.tree.branch) reject(invalid)
  for (const name of ['index.lock', 'HEAD.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
    if (stat(join(selected.dir, name))) reject(dirty)
  }
  await git(['worktree', 'remove', '--', selected.path], '未能移除工作树，请核对锁定状态和本地文件')
}
