import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { open, readFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { GitRelease, GitTarget } from './model.ts'

type Source = Map<string, { data: Buffer; mode: number }>
export type GitPlan = GitTarget & { stewardId: number; issue?: number; tag?: string }

// Protect working files and the index even when no public push is configured.
export async function prepareBaseline(project: string, work: string, original: Source, branch?: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  const candidate = join(work, 'integration-index')
  function git(args: string[], input?: Buffer | string, temporary = false) {
    return new Promise<string>((resolve, reject) => {
      const child = execFile('git', ['--no-replace-objects', '-c', 'core.hooksPath=' + join(work,'no-hooks'),
        '-c','core.fsmonitor=false', ...args], { cwd: project, windowsHide: true, maxBuffer: Infinity,
        env: temporary ? { ...env, GIT_INDEX_FILE: candidate } : env }, (error, stdout) => {
        if (error) reject(Error(`Git ${args[0]} 失败，未推送，请核对本机仓库。`))
        else resolve(stdout.trimEnd())
      })
      child.stdin!.on('error', reject).end(input)
    })
  }
  const index = await git(['rev-parse','--path-format=absolute','--git-path','index'])
  const base = await git(['rev-parse','--verify','HEAD'])
  const before = await readFile(index)
  async function check() {
    if ((branch && await git(['symbolic-ref','HEAD']) !== 'refs/heads/' + branch) || await git(['rev-parse','HEAD']) !== base) throw Error('发布分支或提交已变化，请核对后重试。')
    if (!(await readFile(index)).equals(before)) throw Error('暂存区已变化，请核对后重试。')
  }
  await check()
  if (await git(['diff-index','--cached','--name-only','-z',base,'--'])) throw Error('暂存区有其他改动，不能一并提交。')
  const entries = new Map((await git(['ls-tree','-rz',base])).split('\0').filter(Boolean).map(r => {
    const tab = r.indexOf('\t')
    return [r.slice(tab + 1), r.slice(0,tab).split(' ')]
  }))
  // Compare raw bytes, not a git diff run through repository-supplied clean filters.
  const mode = (file: {mode:number}, old?: string) => process.platform === 'win32' ? old ?? '100644' : file.mode & 0o111 ? '100755' : '100644'
  if (entries.size !== original.size) throw Error('项目有未提交的新增或删除，不能混入本次集成。')
  for (const [name, file] of original) {
    const [old, kind, oid] = entries.get(name) ?? []
    const blob = createHash('sha1').update(`blob ${file.data.length}\0`).update(file.data).digest('hex')
    if (kind !== 'blob' || old !== mode(file,old) || oid !== blob) throw Error(`项目有未提交的修改：${name}，不能混入本次集成。`)
  }
  return { check, git, candidate, index, base, before, entries, mode }
}

// Produce a public, single-parent integration commit. Never fetch a private
// history root into the public repository (it may contain unrelated drafts).
export async function prepareIntegration(project: string, work: string, original: Source, merged: Source,
  job: { id: string; taskId: number; revision: { tree: string; commit?: string } }, plan: GitPlan) {
  const ref = 'refs/heads/' + plan.branch
  const { check, git, candidate, index, base, before, entries, mode } = await prepareBaseline(project,work,original,plan.branch)
  await git(['read-tree',base],undefined,true)
  const edits: string[] = []
  for (const [name] of original) if (!merged.has(name)) edits.push(`0 ${'0'.repeat(40)}\t${name}\0`)
  for (const [name,file] of merged) {
    if (file === original.get(name)) continue
    const oid = await git(['hash-object','--no-filters','-w','--stdin'],file.data)
    edits.push(`${mode(file,entries.get(name)?.[0])} ${oid}\t${name}\0`)
  }
  if (edits.length) await git(['update-index','-z','--index-info'],edits.join(''),true)
  const tree = await git(['write-tree'],undefined,true)
  const message = `集成工作 ${job.taskId} · ${job.revision.tree.slice(0,12)}\n\nSwitchboard-Task: ${job.taskId}\nSwitchboard-Release: ${job.id}\nSwitchboard-Tree: ${job.revision.tree}` +
    (job.revision.commit ? `\nSwitchboard-Delivery: ${job.revision.commit}` : '') + (plan.issue ? `\nRefs: ${plan.repo}#${plan.issue}` : '')
  const commit = edits.length ? await git(['commit-tree',tree,'-p',base,'-m',message]) : base
  const result: GitRelease = { ...plan, base, commit, state: 'pending', pushed: false, message: '已集成，等待推送。' }
  const after = await readFile(candidate)
  let installed = false
  async function swap(undo: boolean) {
    if (!edits.length) return check()
    const from = undo ? commit : base, to = undo ? base : commit
    const lock = await open(index + '.lock', 'wx')
    let renamed = false
    try {
      if (await git(['symbolic-ref','HEAD']) !== ref || !(await readFile(index)).equals(undo ? after : before)) {
        throw Error('分支或暂存区已变更，未覆盖本地内容。')
      }
      await lock.writeFile(undo ? before : after)
      await lock.close()
      await git(['update-ref','-m',`Switchboard ${job.id}`,ref,to,from])
      try { await rename(index + '.lock',index); renamed = true; installed = !undo }
      catch (error) { await git(['update-ref',ref,from,to]); throw error }
    } finally {
      await lock.close()
      if (!renamed) await unlink(index + '.lock')
    }
  }
  return { result, check, install: () => swap(false), rollback: async () => { if (installed) await swap(true) } }
}
