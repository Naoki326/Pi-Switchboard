import { execFile } from 'node:child_process'
import { checkoutRevision, commitDelivery, historyPath, snapshotRevision } from './versions.ts'
import { openLinuxWorkspace } from './linux-workspace.ts'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import type { Revision } from './model.ts'

const exec = promisify(execFile)

async function sourceFiles(project: string, dir: string) {
  if (project === dir || project.startsWith(dir + sep)) throw Error('不能把 Switchboard 数据目录用作项目')
  const git = async (...args: string[]) => (await exec('git', ['-c', 'core.fsmonitor=false', ...args], { cwd: project })).stdout
  let root = project
  while (dirname(root) !== root && !existsSync(join(root, '.git'))) root = dirname(root)
  const index = existsSync(join(root, '.git')) ? undefined : await mkdtemp(join(dir, 'source-'))
  let names: string
  try {
    if (index) await git('init', '--bare', '-q', index)
    names = await git(...index ? ['--git-dir=' + index, '--work-tree=' + project] : [],
      'ls-files', '-z', '--stage', '--cached', '--others', '--exclude-standard', '--', '.')
  } finally {
    if (index) await rm(index, { recursive: true })
  }
  const files: [string, string, number][] = []
  for (const record of names.split('\0').filter(Boolean)) {
    const [mode, name] = record.includes('\t') ? record.split('\t') : ['100644', record]
    if (mode === '160000' || mode === '120000') throw Error(`开发副本暂不支持子模块或链接：${name}`)
    if (/(^|\/)(\.switchboard|\.scratch|\.pi|\.ssh|\.git|\.env(?:\..*)?|\.npmrc|auth\.json|[^/]+\.(pem|key|pfx))($|\/)/i.test(name)) continue
    const file = join(project, name)
    try {
      if ((await realpath(file)) !== file) throw Error(`请先检查项目中的链接：${name}`)
      if (file === dir || file.startsWith(dir + sep) || !(await stat(file)).isFile()) continue
      files.push([name, (await readFile(file)).toString('base64'), mode === '100755' ? 0o755 : 0o644])
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return JSON.stringify(files)
}

export type Workspace = Awaited<ReturnType<typeof openWorkspace>>

// A conflict workspace starts from the exact local bytes observed by the
// merger, not a later checkout. Overlay only after recording that baseline.
type DraftFile = { data: Buffer; mode: number }
export type MergeDraft = { original: Map<string, DraftFile>; changes: { name: string; after?: DraftFile }[] }

export async function openWorkspace(dir: string, id: string, project: string, prior?: Revision, draft?: MergeDraft) {
  const root = prior?.root ?? id
  const store = prior ? await historyPath(dir, root) : join(dir, 'development', root)
  const input = prior ? undefined : draft
    ? JSON.stringify([...draft.original].map(([name, file]) => [name, file.data.toString('base64'), file.mode]))
    : await sourceFiles(project, dir)
  if (!prior) await mkdir(store, { recursive: true })
  const { git, load, openTools, close } = await openLinuxWorkspace(store, project)
  let base: string
  let tools
  try {
    if (prior) {
      base = prior.base
      await checkoutRevision(git, prior)
    } else {
      await load(input!)
      await git('init', '-q')
      await git('add', '--force', '.')
      base = (await git('write-tree')).trim()
      await git('update-ref', 'refs/snapshots/base', base)
      if (draft) {
        const overlay = draft.changes.map(({ name, after }) => [name, after?.data.toString('base64'), after?.mode])
        await load(JSON.stringify(overlay))
      }
    }
    tools = await openTools()
  } catch (error) {
    await close()
    throw error
  }
  const snapshot = () => snapshotRevision(git, id, root, base)
  // A candidate handback pins the selected tree, not any files produced while checking it.
  async function pin(revision: Revision) {
    await git('update-ref', `refs/snapshots/${id}/${revision.tree}`, revision.tree)
    return revision
  }
  const commit = (taskId: number, revision: Revision) => commitDelivery(git, taskId, id, revision, prior)
  // Check the committed tree content, not a mutable working file or the host project.
  async function contains(tree: string, path: string, excerpt: string) {
    const entry = await git('--literal-pathspecs', 'ls-tree', '-z', tree, '--', path)
    if (!/^100(?:644|755) blob /.test(entry) || !entry.endsWith(`\t${path}\0`)) return false
    return (await git('cat-file', 'blob', `${tree}:${path}`)).includes(excerpt)
  }
  return { base, ...tools, snapshot, pin, commit, close, contains }
}
