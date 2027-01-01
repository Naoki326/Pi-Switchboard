import { isUtf8 } from 'node:buffer'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import { reject, type Git, type GitChange, type GitGroup, type GitPatch } from './git-workbench.ts'

const stale = '文件或改动分组已变化，请刷新后重试'
const limit = 2 ** 20
const diffError = '无法读取文件差异，请核对文件状态或输出大小（上限 1 MiB）'
const diffOptions = ['--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty']
const history = (id: string) => ['diff-tree', '--root', '--diff-merges=first-parent', '-r', '--no-commit-id', ...diffOptions, id]
const records = (output: string) => output.split('\0').filter(Boolean)

export async function changes(git: Git): Promise<GitChange[]> {
  const output = await git(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=dirty'])
  return records(output).map(line => ({ index: line[0], worktree: line[1], path: line.slice(3) }))
}

export async function historyChanges(git: Git, id: string): Promise<GitChange[]> {
  const fields = records(await git([...history(id), '--name-status', '-z', '--']))
  const files: GitChange[] = []
  for (let i = 0; i < fields.length; i += 2) files.push({ index: fields[i], worktree: ' ', path: fields[i + 1] })
  return files
}

function checkPath(path: string) {
  if (typeof path !== 'string' || path.includes('\0') || (process.platform === 'win32' && /[\\:]/.test(path)) ||
    path.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) reject('请选择仓库内的明确文件')
}

const conflict = (file: GitChange) => /^(DD|AU|UD|UA|DU|AA|UU)$/.test(file.index + file.worktree)
const literal = (path: string) => ':(top,literal)' + path
const excludeChildren = (path: string) => ':(top,literal,exclude)' + path + '/'

// A staged deletion and a new untracked file can have exactly the same path.
function belongs(file: GitChange, group: GitGroup) {
  if (file.index === '?') return group === 'untracked'
  if (conflict(file)) return group === 'unstaged'
  if (group === 'unstaged') return file.worktree !== ' '
  return group !== 'untracked' && file.index !== ' '
}

export async function stage(git: Git, paths: string[], undo: boolean): Promise<void> {
  if (!Array.isArray(paths) || !paths.length) reject('请选择要操作的文件')
  paths.forEach(checkPath)
  const selected = new Set(paths), available = new Set<string>(), removals = new Set<string>()
  for (const file of await changes(git)) {
    if (conflict(file)) {
      if (selected.has(file.path)) reject('请先在本机处理文件的合并冲突')
    } else if (undo ? !belongs(file, 'staged') : file.worktree === ' ') continue
    available.add(file.path)
    if (undo ? file.index === 'A' : file.worktree === 'D') removals.add(file.path)
  }
  for (const path of selected) if (!available.has(path)) reject(stale)

  // A file/directory swap may evict other index entries, even with literal
  // pathspecs. Removing the old entry alone is safe; inserting its replacement isn't.
  const implicit = new Set<string>()
  for (const path of available) {
    for (let slash = path.indexOf('/'); slash >= 0; slash = path.indexOf('/', slash + 1)) {
      const parent = path.slice(0, slash)
      if (!available.has(parent)) continue
      const [remove, insert] = removals.has(parent) ? [parent, path] : [path, parent]
      if (!selected.has(insert)) continue
      if (!selected.has(remove)) reject('文件与目录互换，请先处理原文件或一并选择受影响的文件')
      implicit.add(remove)
    }
  }
  const specs = [...selected].filter(path => !implicit.has(path)).flatMap(path => [literal(path), excludeChildren(path)])
  // Path-limited reset implicitly uses the empty tree on an unborn branch.
  const command = undo ? ['reset', '-q', '--no-refresh'] : ['add']
  await git([...command, '--pathspec-from-file=-', '--pathspec-file-nul'],
    undo ? '无法撤销所选文件的暂存' : '无法暂存所选文件', specs.join('\0') + '\0')
}

// git diff --no-index exits 1 for differences; the Git adapter intentionally
// discards output on error. Read only a status-listed regular file instead.
async function newFile(root: string, path: string) {
  const parts = path.split('/')
  let dir = root
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part)
    if (!(await lstat(dir)).isDirectory()) reject(stale)
  }
  const name = join(root, path)
  const stat = await lstat(name, { bigint: true })
  if (!stat.isFile()) reject(stale)
  const file = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = await file.stat({ bigint: true })
    if (stat.dev !== opened.dev || stat.ino !== opened.ino) reject(stale)
    const data = Buffer.alloc(Math.min(Number(stat.size), limit))
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset)
      if (!bytesRead) reject(stale)
      offset += bytesRead
    }
    if (data.includes(0)) return null
    if (stat.size > limit) reject(diffError)
    if (!isUtf8(data)) return null
    const quote = (name: string) => /[\x00-\x1f"\\]/.test(name) ? JSON.stringify(name) : name
    const a = quote('a/' + path), b = quote('b/' + path)
    const header = `diff --git ${a} ${b}\nnew file mode ${stat.mode & 0o111n ? '100755' : '100644'}\n`
    if (!data.length) return header
    const text = data.toString(), lines = text.replace(/\n$/, '').split('\n')
    const tail = text.endsWith('\n') ? '' : '\\ No newline at end of file\n'
    return `${header}--- /dev/null\n+++ ${b}\n@@ -0,0 +1,${lines.length} @@\n+${lines.join('\n+')}\n${tail}`
  } finally { await file.close() }
}

function preview(text: string | null): GitPatch {
  if (text === null || text.includes('\0') || /^Binary files .* differ$/m.test(text)) return { patch: '', binary: true }
  if (!text) reject(stale)
  if (Buffer.byteLength(text) > limit) reject(diffError)
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) reject('差异中包含私钥，无法预览')
  const patch = text.replace(/:\/\/[^/\s@]+@/g, '://***@')
    .replace(/(\b(?:Bearer|Basic)[ \t]+)[^\s"']+/gi, '$1***')
    .replace(/((?:password|token|secret|api[_-]?key)["']?[ \t]*[:=])[^\r\n]+/gi, '$1***')
  return { patch, binary: false, ...(patch !== text && { masked: true }) }
}

export async function patch(git: Git, root: string, path: string, group: GitGroup, id?: string): Promise<GitPatch> {
  checkPath(path)
  if (group === 'history' && !id) reject('请选择提交')
  const files = group === 'history' ? await historyChanges(git, id!) : await changes(git)
  const file = files.find(file => file.path === path && belongs(file, group))
  if (!file) reject(stale)
  if (group === 'untracked') {
    const text = await newFile(root, path).catch(() => reject(diffError))
    return preview(text)
  }
  const command = group === 'history' ? history(id!) : ['diff', ...diffOptions, ...(group === 'staged' ? ['--cached'] : [])]
  // The default combined merge diff has three columns, not unified hunks.
  if (conflict(file)) {
    const status = file.index + file.worktree
    command.push(status === 'DD' ? '--base' : status === 'DU' || status === 'UA' ? '--theirs' : '--ours')
  }
  const output = await git([...command, '--patch', '--no-color', '--unified=3', '--submodule=short', '--',
    literal(path), excludeChildren(path)], diffError)
  return preview(output)
}
