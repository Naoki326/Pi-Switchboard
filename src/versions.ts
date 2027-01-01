import { execFile } from 'node:child_process'
import { mkdir, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { boundResource, selectResource } from './project-resources.ts'
import type { Candidate, CodeStart, Revision } from './model.ts'

const exec = promisify(execFile)
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/
const oid = /^[\da-f]{40}$/

export async function historyPath(dir: string, root: string) {
  if (!uuid.test(root)) throw Error('代码历史库标识无效')
  const path = join(await realpath(dir), 'development', root)
  if ((await realpath(path).catch(() => '')) !== path) throw Error('代码历史库缺失或路径已变化')
  return path
}

// 没有改动的开发也有快照；只有无文件权限或尚未支持副本的旧执行可以没有。
export function revisionFor(db: DatabaseSync, id: string, taskId: number): Revision | undefined {
  const row = db.prepare(`SELECT r.access,r.revision,r.deliveryCommit,v.data,t.startRoot,t.startTree,r.cwd,
    coalesce(s.cwd,(SELECT cwd FROM candidates WHERE id=t.startCandidateId)) AS startPath FROM runs r
    JOIN tasks t ON t.id=r.taskId LEFT JOIN runs s ON s.id=t.startRunId LEFT JOIN revisions v ON v.runId=r.id WHERE r.id=? AND r.taskId=?`).get(id, taskId)
  if (!row) throw Error('找不到本工作的执行记录')
  if (!row.data && !row.access && !row.revision) return
  if (!row.data) throw Error('执行的代码快照缺失，不能接续')
  let saved: Revision
  try { saved = JSON.parse(String(row.data)) } catch { throw Error('代码快照损坏，不能接续') }
  if (!saved || typeof saved.root !== 'string' || !uuid.test(saved.root) || !oid.test(saved.tree) || !oid.test(saved.base) ||
      !Array.isArray(saved.files) || typeof saved.patch !== 'string' ||
      !!saved.files.length !== (saved.tree !== saved.base) || (saved.files.length ? saved.tree : null) !== row.revision) {
    throw Error('代码快照与工作或版本不匹配，不能接续')
  }
  const ownHistory = row.startRoot && row.startPath === row.cwd ? saved.root === row.startRoot && saved.base === row.startTree :
    db.prepare('SELECT 1 FROM runs WHERE id=? AND taskId=? AND cwd IS ?').get(saved.root, taskId, row.cwd)
  // 已有建档起点的工作也可在某一步从另一份交付另开历史。只认本工作实际接续的执行及其锁定的树。
  const stepHistory = !ownHistory && db.prepare(`SELECT 1 FROM dependency_runs c JOIN task_dependencies p ON p.id=c.planId
    JOIN runs r ON r.id=c.runId, json_each(p.plan,'$.inputs') i WHERE c.runId=? AND r.taskId=? AND r.cwd IS ?
    AND ((json_extract(i.value,'$.kind')='version' AND json_extract(i.value,'$.matched.revision')=?)
      OR (json_extract(i.value,'$.kind')='selection' AND json_extract(i.value,'$.selection.versions.tree')=?
        AND json_extract(i.value,'$.selection.runId')=json_extract(r.intent,'$.relocateFrom')
        AND json_extract(i.value,'$.selection.runId')=json_extract(i.value,'$.matched.id')))`)
    .get(saved.root,taskId,row.cwd,saved.base,saved.base)
  const candidateHistory = !ownHistory && db.prepare(`SELECT 1 FROM candidates WHERE id=? AND taskId=? AND cwd=?
    AND json_extract(summary,'$.base')=?`).get(saved.root, taskId, row.cwd, saved.base)
  // 冲突补充以发布编号另建历史库，基准是发布时的项目树，而非工作的初始树。
  if (!ownHistory && !candidateHistory && !stepHistory && !db.prepare(`SELECT 1 FROM releases a JOIN runs r ON r.id=a.runId AND r.revision=a.revision
    JOIN team_changes c ON c.id=a.repairTransferId AND c.taskId=r.taskId AND c.kind='transfer'
    WHERE a.id=? AND r.taskId=? AND r.cwd IS ? AND a.status='conflict'`).get(saved.root, taskId, row.cwd)) {
    throw Error('代码快照与工作历史库不匹配，不能接续')
  }
  if (row.deliveryCommit) saved.commit = String(row.deliveryCommit)
  return saved
}

export function codeDelivery(db: DatabaseSync, projectId: number, start: CodeStart, pinned = false) {
  if (!Number.isSafeInteger(projectId) || !start || typeof start !== 'object' ||
      Object.keys(start).some(key => !['taskId', 'runId', 'tree'].includes(key)) ||
      !Number.isSafeInteger(start.taskId) || typeof start.runId !== 'string' || !uuid.test(start.runId) ||
      typeof start.tree !== 'string' || !oid.test(start.tree)) throw Error('请选择本项目的来源工作、代码交付和完整版本，不接受路径或自定义快照')
  const delivery = db.prepare(`SELECT 1 FROM deliveries d JOIN tasks t ON t.id=d.taskId JOIN run_sources p ON p.runId=d.id
    WHERE p.id=? AND t.id=? AND d.id=? AND d.revision=? AND d.access='develop' AND d.agentId IS NOT NULL
      AND (t.projectId=p.id OR ?)`)
    .get(projectId, start.taskId, start.runId, start.tree, Number(pinned))
  if (!delivery) throw Error('未找到匹配的代码交付，请核对项目、来源工作、执行记录和版本')
  selectResource(db, projectId, boundResource(db, start.runId, projectId))
  const revision = revisionFor(db, start.runId, start.taskId)
  if (!revision || revision.tree !== start.tree || revision.base === start.tree) throw Error('来源版本与代码快照不匹配')
  return revision
}

export function candidateRevision(db: DatabaseSync, taskId: number, candidateId: string, projectId: number) {
  const row = db.prepare(`SELECT resourceId,resourceRevision FROM candidate_sources
    WHERE taskId=? AND id=? AND projectId=?`).get(taskId, candidateId, projectId)
  if (!row) throw Error('请选择本项目下父任务的可用候选')
  selectResource(db, projectId, { id: Number(row.resourceId), revision: Number(row.resourceRevision) })
  return candidateSnapshot(db, taskId, candidateId, projectId)
}

export function candidateSnapshot(db: DatabaseSync, taskId: number, candidateId: string, projectId: number) {
  const row = db.prepare(`SELECT summary,patch FROM candidates WHERE taskId=? AND id=? AND projectId=? AND patch IS NOT NULL`)
    .get(taskId, candidateId, projectId)
  if (!row) throw Error('候选快照缺失')
  const candidate: Candidate = JSON.parse(String(row.summary))
  const { id, tree, base, files } = candidate
  if (id !== candidateId || !uuid.test(id) || !tree || !oid.test(tree) || !base || !oid.test(base) || !files) throw Error('候选快照缺失')
  return { candidate, revision: { root: id, tree, base, files, patch: String(row.patch) } }
}

// 没有本工作接续版本时才使用工作起点。不能带入来源补丁，也不能把来源的历史库挂给新执行。
export function initialRevision(db: DatabaseSync, task: Record<string, unknown>): Revision | undefined {
  const { startTaskId, startRunId, startTree, startRoot } = task
  if ([startTaskId, startRunId, startTree, startRoot].every(value => value === null)) return
  if (task.startCandidateId) {
    const row = db.prepare('SELECT projectId FROM candidates WHERE id=?').get(String(task.startCandidateId))
    if (row && row.projectId !== task.projectId) return
    const { revision } = candidateRevision(db, Number(startTaskId), String(task.startCandidateId), Number(task.projectId))
    if (revision.tree !== startTree || typeof startRoot !== 'string' || !uuid.test(startRoot)) throw Error('候选起点不匹配')
    return { root: startRoot, base: startTree, tree: startTree, files: [], patch: '' }
  }
  const start = { taskId: Number(startTaskId), runId: String(startRunId), tree: String(startTree) }
  // 已固定的起点看来源执行当时的目录，不随来源工作移动，也不会带到新项目。
  const source = db.prepare('SELECT projectId AS id FROM run_resources WHERE runId=?').get(start.runId)
  if (source && source.id !== task.projectId) return
  codeDelivery(db, Number(task.projectId), start, true)
  if (typeof startRoot !== 'string' || !uuid.test(startRoot)) throw Error('工作起点的代码历史库缺失')
  return { root: startRoot, base: start.tree, tree: start.tree, files: [], patch: '' }
}

// 仅从本地只读提取指定树及其对象，不检出文件、不复制配置、不共享对象目录。
export async function forkHistory(dir: string, source: Revision, runId: string, root: string = crypto.randomUUID()) {
  if (!uuid.test(root) || !uuid.test(runId)) throw Error('代码历史库标识无效')
  const origin = await historyPath(dir, source.root)
  const store = join(dir, 'development', root)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_ALLOW_PROTOCOL: 'file' })
  const git = async (...args: string[]) => (await exec('git', args, { cwd: store, env })).stdout.trim()
  const discard = () => rm(store, { recursive: true, force: true })
  await mkdir(store)
  try {
    await git('init', '--bare', '--template=', '-q')
    await git('config', 'core.filemode', 'true')
    await git('config', 'core.ignorecase', 'false')
    await git('-c', 'fetch.fsckObjects=true', 'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
      origin, `refs/snapshots/${runId}/${source.tree}:refs/snapshots/base`)
    if (await git('rev-parse', 'refs/snapshots/base') !== source.tree || await git('cat-file', '-t', source.tree) !== 'tree') {
      throw Error('不是指定的源码树')
    }
    return { root, discard }
  } catch (error) {
    await discard()
    throw Error('来源代码版本缺失、损坏或不匹配，请检查历史库和 Git 环境', { cause: error })
  }
}

// 工作区提供带独立索引的隔离 Git，文件内容不经过文本转换。
type Git = (...args: string[]) => Promise<string>

export async function checkoutRevision(git: Git, prior: Revision, target: 'worktree' | 'index' = 'worktree') {
  try {
    const base = await git('rev-parse', '--verify', 'refs/snapshots/base')
    if (base.trim() !== prior.base) throw Error('历史库的基准不匹配')
    await git('read-tree', '--reset', ...target === 'worktree' ? ['-u'] : [], prior.tree)
  } catch (error) {
    throw Error(`接续版本 ${prior.tree} 缺失、基准不匹配或无法检出：${(error as Error).message}`, { cause: error })
  }
}

// Delivery commits stay in the private history. Their parent is the actual
// starting point of this iteration, not the host branch or an unrelated task.
export async function commitDelivery(git: Git, taskId: number, id: string, revision: Revision, prior?: Revision) {
  const commit = (tree: string, message: string, parent?: string) => git(
    '-c', 'user.name=Switchboard', '-c', 'user.email=switchboard@localhost',
    'commit-tree', tree, ...parent ? ['-p', parent] : [], '-m', message).then(s => s.trim())
  // An unchanged handback of an uncommitted assignment or candidate is its
  // first delivery. Show the actual changes instead of parenting it to itself.
  const start = prior && prior.tree !== revision.tree ? prior.tree : revision.base
  const parent = prior?.commit ?? await commit(start, '工作 ' + taskId + ' · 开发起点')
  const result = await commit(revision.tree, '工作 ' + taskId + ' · 交付 ' + id + '\n\nSwitchboard-Tree: ' + revision.tree, parent)
  await git('update-ref', 'refs/deliveries/' + id, result)
  return result
}

export async function snapshotRevision(git: Git, id: string, root: string, base: string): Promise<Revision> {
  await git('add', '--all', '.')
  const tree = (await git('write-tree')).trim()
  await git('update-ref', `refs/snapshots/${id}/${tree}`, tree)
  return describeRevision(git, root, base, tree)
}

export async function describeRevision(git: Git, root: string, base: string, tree: string): Promise<Revision> {
  const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', base, tree]
  const files = (await git(...diff, '--name-only', '-z')).split('\0').filter(Boolean)
  const patch = await git(...diff, '--binary')
  return { root, base, tree, files, patch }
}
