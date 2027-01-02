import { documentText } from './document-text.ts'
import { openApfsStorage } from './apfs-storage.ts'
import { macosSandbox } from './macos-sandbox.ts'
import { lifetime } from './workspace-lifetime.ts'
import { managedWorkspace, serveWorkspaces } from './workspace-keeper.ts'
import { hostExcludes, sourceFiles } from './source-files.ts'
import { commitDelivery, historyPath, snapshotRevision } from './versions.ts'
import { openLinuxWorkspace } from './linux-workspace.ts'
import { mkdir } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import type { Revision } from './model.ts'

export { sourceFiles }

async function sourceInput(project: string, dir: string) {
  const files: [string, string, number][] = []
  for await (const { name, data, mode } of sourceFiles(project, dir)) files.push([name, data.toString('base64'), mode])
  return JSON.stringify(files)
}

export type Workspace = Awaited<ReturnType<typeof openLocal>>

// A conflict workspace starts from the exact local bytes observed by the
// merger, not a later checkout. Overlay only after recording that baseline.
type DraftFile = { data: Buffer; mode: number }
export type MergeDraft = { original: Map<string, DraftFile>; changes: { name: string; after?: DraftFile }[] }

export async function openWorkspace(dir: string, id: string, project: string, prior?: Revision, draft?: MergeDraft): Promise<Workspace> {
  if (process.platform === 'win32') return managedWorkspace(dir, id, project, prior, undefined, draft)
  if (process.platform !== 'darwin') return openLocal(dir, id, project, prior, draft)
  if (draft) throw Error('macOS 工作区暂不支持合并冲突草稿，未导入当前项目')
  return managedWorkspace(dir, id, project, prior, prior ? undefined : await hostExcludes())
}

// Only the trusted keeper runs this module as an IPC entry point.
if (import.meta.main && process.send && ['darwin', 'win32'].includes(process.platform)) {
  serveWorkspaces((dir, id, project, prior, excludes, draft) => openLocal(dir, id, project, prior, draft, excludes))
}

async function openLocal(dir: string, id: string, project: string, prior?: Revision, draft?: MergeDraft, excludes?: string) {
  if (process.platform === 'darwin') {
    function local(path: string) {
      const name = relative(project, resolve(project, path))
      if (name === '..' || name.startsWith('..' + sep) || name.includes(':')) throw Error('路径超出开发工作区')
      return './' + name
    }
    const { work, git, base, snapshot, close, rollback } = await openApfsStorage(dir, id, project, prior, excludes)
    try {
      const sandbox = await macosSandbox(work, process.execPath)
      const lease = lifetime(close)
      const { track } = lease
      const { pin, commit, contains } = historyTools(git, id, prior)
      return {
        base, close: lease.close, snapshot: track(snapshot), pin: track(pin), commit: track(commit), contains: track(contains),
        command: track((script: string, signal?: AbortSignal, timeout?: number, stream?: (data: Buffer) => void) =>
          sandbox.command(script, signal ? AbortSignal.any([lease.signal, signal]) : lease.signal, timeout, stream)),
        read: track((path: string) => sandbox.read(local(path))),
        readFile: track((path: string) => sandbox.readFile(local(path))),
        write: track((path: string, data: string | Buffer) => sandbox.write(local(path), data)),
        access: track((path: string) => sandbox.access(local(path))),
        mkdirParent: track((path: string) => sandbox.mkdirParent(local(path))),
        list: track((path: string) => sandbox.list(local(path))),
        grep: track((path: string, pattern: string) => sandbox.grep(local(path), pattern)),
      }
    } catch (error) {
      await rollback()
      throw error
    }
  }
  if (process.platform === 'win32') {
    const { openWindowsWorkspace } = await import('./windows-workspace.ts')
    const { git, track, ...workspace } = await openWindowsWorkspace(dir, id, project, prior, draft)
    const { pin, commit, contains } = historyTools(git, id, prior)
    return { ...workspace, pin: track(pin), commit: track(commit), contains: track(contains) }
  }
  const root = prior?.root ?? id
  const store = prior ? await historyPath(dir, root) : join(dir, 'development', root)
  const input = prior ? undefined : draft
    ? JSON.stringify([...draft.original].map(([name, file]) => [name, file.data.toString('base64'), file.mode]))
    : await sourceInput(project, dir)
  if (!prior) await mkdir(store, { recursive: true })
  const { git, initialize, load, checkout, openTools, close } = await openLinuxWorkspace(store, project)
  let base: string
  let tools
  try {
    if (prior) {
      base = prior.base
      await checkout(prior)
    } else {
      await initialize(input!)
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
  return { base, ...tools, snapshot, close, ...historyTools(git, id, prior) }
}

function historyTools(git: Awaited<ReturnType<typeof openLinuxWorkspace>>['git'], id: string, prior?: Revision) {
  // A candidate handback pins the selected tree, not any files produced while checking it.
  async function pin(revision: Revision) {
    await git('update-ref', `refs/snapshots/${id}/${revision.tree}`, revision.tree)
    return revision
  }
  const commit = (taskId: number, revision: Revision) => commitDelivery(git, taskId, id, revision, prior)
  // Check the committed tree content, not a mutable working file or the host project.
  async function contains(tree: string, path: string, excerpt: string) {
    const entry = await git('--literal-pathspecs', 'ls-tree', '-z', tree, '--', path)
    if (!entry) return null
    if (!/^100(?:644|755) blob /.test(entry) || !entry.endsWith(`\t${path}\0`)) throw Error('不是可读的文档文件')
    return documentText(await git.bytes('cat-file', 'blob', `${tree}:${path}`)).includes(excerpt)
  }
  return { pin, commit, contains }
}
