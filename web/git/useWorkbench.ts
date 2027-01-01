import { useEffect, useRef, useState } from 'react'
import type { GitChange, GitFile, GitPatch, GitSnapshot, Worktree } from '../../src/git-workbench.ts'
import type { Project, Revision, RunSummary, Task } from '../../src/model.ts'
import { api } from '../forms.tsx'

export type Copy = { task: Task; run: RunSummary }
export type Preview = { token: string; source: string; target: string; commit: string; url: string; base: string | null; pending: string[]; expires: number }
type View = { files: GitFile[]; id?: string; copy?: Copy; patches?: GitPatch[] }
export type Stats = { staged: Stat[]; unstaged: Stat[] }
type Stat = { path: string; added: string; deleted: string }
type Popup = 'new' | 'push' | Worktree
export type Page = 'work' | 'graph' | 'diff'

function workspace(changes: GitChange[]): View {
  const files: GitFile[] = []
  for (const { index, worktree, path } of changes) {
    if (index === '?') files.push({ path, status: '?', group: 'untracked' })
    else if (['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(index + worktree)) {
      files.push({ path, status: 'U', group: 'unstaged' })
    } else {
      if (worktree !== ' ') files.push({ path, status: worktree, group: 'unstaged' })
      if (index !== ' ') files.push({ path, status: index, group: 'staged' })
    }
  }
  return { files }
}

// The private report uses --no-renames for both the ordered file list and the patch.
function copyView(copy: Copy, revision?: Revision): View {
  if (!revision) return { copy, files: [] }
  const chunks = revision.patch.split(/^(?=diff --git )/m)
  if (revision.files.length !== chunks.length) throw Error('副本差异与文件清单不匹配，请在工作页核对')
  return {
    copy, files: revision.files.map((path, i) => ({ path, group: 'history',
      status: /^new file mode /m.test(chunks[i]) ? 'A' : /^deleted file mode /m.test(chunks[i]) ? 'D' : 'M' })),
    patches: chunks.map(patch => ({ patch, binary: /^GIT binary patch$/m.test(patch) })),
  }
}

function failure(error: unknown, unknown: string) {
  return error instanceof Error && !(error instanceof TypeError || error instanceof SyntaxError) ? error.message : unknown
}

export function useWorkbench(project: Project & { path: string; resource: Project['resources'][number] }) {
  const [snapshot, setSnapshot] = useState<GitSnapshot>()
  const [view, setView] = useState<View>({ files: [] })
  const [file, select] = useState<GitFile | null>(null)
  const [patch, setPatch] = useState<GitPatch | null>(null)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [stats, setStats] = useState<Stats>()
  const [page, show] = useState<Page>('work')
  const [popup, open] = useState<Popup>()
  const [preview, review] = useState<Preview>()
  const [error, fail] = useState('')
  const [receipt, report] = useState('')
  const [busy, mark] = useState(false)
  const running = useRef(false)
  const active = snapshot?.active
  const path = active?.path ?? project.path
  const expected = active && { head: active.head, branch: active.branch }
  const target = { tree: path, expected }
  const draft = drafts[path] ?? ''
  const describe = (text: string) => setDrafts(old => ({ ...old, [path]: text }))
  const { id, revision: resourceRevision } = project.resource
  const request = (op: string, body: object) => api(`/projects/${project.id}/git/${op}`, { ...body, resource: { id, revision: resourceRevision } })

  // One project has one Git command slot. Hold it through the operation and its read-back.
  async function run(action: () => Promise<void>, unknown = '未取得结果，请核对本机仓库；不会自动重试') {
    if (running.current) return
    running.current = true
    mark(true); fail('')
    try { await action() }
    catch (e) { fail(failure(e, unknown)) }
    finally { running.current = false; mark(false) }
  }

  async function readFile(tree: string, next: View, item: GitFile | null) {
    select(item); setPatch(null)
    if (!item) return
    if (next.patches) return setPatch(next.patches[next.files.indexOf(item)])
    const result = await request('patch', { tree, id: next.id, path: item.path, group: item.group })
    setPatch(result)
  }

  async function display(tree: string, next: View, preferred?: GitFile | null) {
    const item = next.files.find(f => f.path === preferred?.path && f.group === preferred.group) ??
      next.files.find(f => f.path === preferred?.path) ?? next.files[0] ?? null
    setView(next)
    await readFile(tree, next, item)
  }

  async function load(tree: string, preferred?: GitFile | null, selected?: string) {
    const data: GitSnapshot = await request('snapshot', { tree })
    setSnapshot(data)
    setStats(undefined)
    if (selected && data.log.some(c => c.id === selected)) await revision(selected, data)
    else await display(tree, workspace(data.changes), preferred)
  }
  useEffect(() => { void run(() => load(project.path)) }, [project.path])

  async function revision(id: string, data: GitSnapshot) {
    const tree = data.active.path
    const changes: GitChange[] = await request('revision', { tree, id })
    await display(tree, { id, files: changes.map(c => ({ path: c.path, status: c.index, group: 'history' })) })
  }
  function inspect(id: string | null) {
    void run(async () => {
      show('work')
      if (!id) return display(path, workspace(snapshot!.changes))
      let data = snapshot!
      if (!data.log.some(c => c.id === id)) {
        // A distant tag can be thousands of pages away. Read from that tip directly.
        const page = await request('history', { tree: path, offset: 0, focus: id })
        data = { ...data, ...page, focus: id }
        setSnapshot(data)
      }
      await revision(id, data)
    })
  }
  async function nextPage(data: GitSnapshot): Promise<GitSnapshot> {
    const page = await request('history', { tree: path, offset: data.log.length, focus: data.focus })
    const seen = new Set(data.log.map(c => c.id))
    if (page.log.some((c: GitSnapshot['log'][number]) => seen.has(c.id))) throw Error('提交历史已变化，请刷新')
    return { ...data, log: data.log.concat(page.log), more: page.more }
  }
  function inspectCopy(copy: Copy) {
    void run(async () => {
      const revision = copy.run.revision ? (await api(`/runs/${copy.run.id}/report`)).changes : undefined
      show('work')
      await display(path, copyView(copy, revision))
    })
  }
  function switchTree(tree: string) {
    void run(async () => { show('work'); report(''); await load(tree) })
  }
  function stage(files: GitFile[], undo: boolean) {
    void run(async () => {
      report('')
      const result = await request(undo ? 'unstage' : 'stage', { ...target, paths: files.map(f => f.path) })
      report(`${result.message} · ${files.length} 个文件`)
      const preferred = file && files.includes(file) ? file : files[0]
      await load(path, { ...preferred, group: undo ? 'unstaged' : 'staged' })
    })
  }
  function commit() {
    void run(async () => {
      report('')
      const result = await request('commit', { ...target, message: draft })
      describe(''); report(`已提交暂存区 · ${result.commit}，未推送`); show('work')
      await load(path, null, result.commit)
    })
  }
  function sync(op: 'fetch' | 'pull') {
    void run(async () => {
      report('')
      const result = await request(op, target)
      report(`${result.message} · origin/${result.branch} ${result.commit.slice(0, 10)} · 本地 ${result.head.slice(0, 10)}`)
      await load(path, file, view.id)
    })
  }
  function add(branch: string, dir: string, start: string) {
    void run(async () => {
      const result = await request('add-tree', { branch, path: dir, start })
      open(undefined); show('work'); report(`已创建工作树 · ${result.path}`)
      await load(result.path)
    })
  }
  function remove(tree: Worktree) {
    void run(async () => {
      const result = await request('remove-tree', { path: tree.path, head: tree.head, identity: tree.identity })
      open(undefined); report(result.message)
      setDrafts(old => { const next = { ...old }; delete next[tree.path]; return next })
      await load(path, file, view.id)
    })
  }
  function push(branch: string, peek: boolean) {
    void run(async () => {
      report('')
      if (peek) return review(await request('push-preview', { ...target, target: branch }))
      const body = preview ? { token: preview.token } : { target: branch }
      review(undefined); open(undefined)
      const r = await request('push', { ...target, ...body })
      const text = `${r.message} · ${r.branch} · ${r.commit}` + (r.actual === undefined ? '' : ` · 回读：${r.actual ?? '目标分支不存在'}`)
      if (r.state === 'unverified') fail(text)
      else report(text)
    }, '推送结果未核验，请直接检查目标；不会自动重推')
  }
  function dismiss() {
    if (busy) return
    open(undefined); fail('')
    if (preview) void run(async () => {
      review(undefined)
      report((await request('cancel-preview', { token: preview.token })).message)
    })
  }
  return { snapshot, view, file, patch, busy, page, show, error, fail, receipt, report, popup, open, preview, dismiss,
    draft, describe, inspect, inspectCopy, switchTree, stage, commit, sync, add, remove, push,
    stats, toggleStats: () => run(async () => setStats(stats ? undefined : await request('diff', { tree: path }))),
    refresh: () => run(() => load(path, file, view.id)),
    more: () => run(async () => setSnapshot(await nextPage(snapshot!))),
    select: (item: GitFile) => run(async () => { show('diff'); await readFile(path, view, item) }) }
}
export type Workbench = ReturnType<typeof useWorkbench>
