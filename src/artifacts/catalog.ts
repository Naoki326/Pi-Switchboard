import { execFile } from 'node:child_process'
import type { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { historyPath, revisionFor } from '../versions.ts'
import type { Snapshot } from './store.ts'
import { matchViews, moduleDigest, packageLimit, parseViewIndex, parseViewManifest, validateViewPackage, ViewPackageError, type View } from './view-package.ts'

type Tree = { root: string; tree: string }
type Entry = View & { manifestDigest: string }
const exec = promisify(execFile)
const indexPath = 'artifact-views/index.json'

async function fixedFiles(dir: string, { root, tree }: Tree, ref?: string) {
  if (!/^[a-f0-9]{40}$/.test(tree)) throw Error('视图树无效')
  const cwd = await historyPath(dir, root)
  const git = async (...args: string[]) => (await exec('git', ['--git-dir=.', '--literal-pathspecs', ...args], {
    cwd, encoding: 'buffer', maxBuffer: packageLimit, timeout: 5000, windowsHide: true,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_NO_REPLACE_OBJECTS: '1' },
  })).stdout
  if (ref && (await git('rev-parse', '--verify', `refs/snapshots/${ref}`)).toString().trim() !== tree) throw Error('视图树与固定版本不符')
  return async (path: string) => {
    const entry = (await git('ls-tree', '-lz', tree, '--', path)).toString()
    if (!entry) return
    const match = /^100(?:644|755) blob ([a-f0-9]{40}) +(\d+)\t/.exec(entry)
    if (!match || entry.slice(match[0].length) !== path + '\0' || Number(match[2]) > packageLimit) throw Error('视图文件无效')
    const bytes = await git('cat-file', 'blob', match[1])
    if (bytes.length !== Number(match[2])) throw Error('视图文件长度不符')
    return bytes
  }
}

async function workspaceViews(dir: string, fixed: Tree, ref?: string): Promise<Entry[]> {
  const read = await fixedFiles(dir, fixed, ref)
  const index = await read(indexPath)
  if (!index) return []
  const views = []
  for (const pin of parseViewIndex(index)) {
    const folder = `artifact-views/${pin.id}/`
    const manifest = await read(folder + 'manifest.json')
    if (!manifest) throw new ViewPackageError(`${pin.id} 缺少 manifest.json`)
    const module = await read(folder + parseViewManifest(pin, manifest).entry)
    if (!module) throw new ViewPackageError(`${pin.id} 缺少视图模块`)
    views.push({ ...await validateViewPackage(pin, manifest, module), manifestDigest: moduleDigest(manifest) })
  }
  return views
}

export function installCatalog(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS view_catalog(
    project INTEGER, path TEXT, generation INTEGER, root TEXT, tree TEXT, views TEXT,
    PRIMARY KEY(project,path)) STRICT;
    CREATE TABLE IF NOT EXISTS view_versions(
      project INTEGER, path TEXT, id TEXT, version TEXT, hash TEXT, PRIMARY KEY(project,path,id,version)) STRICT;
    CREATE TABLE IF NOT EXISTS view_previews(
      runId TEXT PRIMARY KEY, project INTEGER, path TEXT, root TEXT, tree TEXT, views TEXT) STRICT;`)
}

function scope(db: DatabaseSync, runId: string) {
  return db.prepare(`SELECT p.id project,p.path,r.rowid generation,r.taskId FROM runs r JOIN tasks t ON t.id=r.taskId
    JOIN projects p ON p.id=t.projectId AND p.path=r.cwd WHERE r.id=?`).get(runId)
}

export async function checkedViews(db: DatabaseSync, dir: string, runId: string) {
  const origin = scope(db, runId)
  const fixed = origin && revisionFor(db, runId, Number(origin.taskId))
  if (!origin || !fixed) throw new ViewPackageError('无法核实本次项目版本')
  const views = await workspaceViews(dir, fixed)
  const known = db.prepare('SELECT hash FROM view_versions WHERE project=? AND path=? AND id=? AND version=?')
  for (const view of views) {
    const row = known.get(origin.project, origin.path, view.id, view.version)
    if (row && row.hash !== view.manifestDigest) throw new ViewPackageError(`${view.id} 同版本视图内容不同，请同步提升清单和索引版本`)
  }
  return { tree: fixed.tree, views }
}

export async function visibleViews(db: DatabaseSync, dir: string, runId: string) {
  const origin = scope(db, runId)
  const fixed = origin && revisionFor(db, runId, Number(origin.taskId))
  if (!fixed) return []
  const cached = db.prepare('SELECT views FROM view_catalog WHERE project=? AND path=? AND root=? AND tree=?')
    .get(origin.project, origin.path, fixed.root, fixed.tree)
  const views: Entry[] = cached ? JSON.parse(String(cached.views)) : await workspaceViews(dir, fixed)
  return views.map(({ id, version, accepts, apiMajor, requiredFeatures, default: preferred }) =>
    ({ id, version, accepts, apiMajor, requiredFeatures, default: preferred }))
}

// Only the caller that opened without a prior revision may publish a project start.
export async function recordViews(db: DatabaseSync, dir: string, runId: string, source: 'project' | { startingTree: string }) {
  const origin = scope(db, runId)
  if (!origin) return
  const { project, path, generation } = origin
  const fixed = revisionFor(db, runId, Number(origin.taskId))
  if (!fixed) return
  const { root, tree } = fixed
  if (source === 'project') {
    if (root !== runId || tree !== fixed.base) return
    const reserved = db.prepare(`INSERT INTO view_catalog VALUES(?,?,?,NULL,NULL,'[]')
      ON CONFLICT(project,path) DO UPDATE SET generation=excluded.generation WHERE generation < excluded.generation`)
      .run(project, path, generation)
    if (!reserved.changes) return
  } else if (tree === source.startingTree) return
  let views = await workspaceViews(dir, fixed, source === 'project' ? 'base' : `${runId}/${tree}`)
  if (source !== 'project') {
    const before = await (await fixedFiles(dir, { root, tree: source.startingTree }))(indexPath)
    const pins = before ? parseViewIndex(before) : []
    views = views.filter(v => !pins.some(p => p.id === v.id && p.version === v.version && p.digest === v.digest))
    if (!views.length) return
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    const current = db.prepare('SELECT generation,views FROM view_catalog WHERE project=? AND path=?').get(project, path)
    const owner = scope(db, runId)
    if (owner?.project !== project || owner.path !== path || Number(current?.generation ?? 0) > Number(generation)) {
      db.exec('ROLLBACK')
      return
    }
    if (source === 'project') {
      const pin = db.prepare(`INSERT INTO view_versions VALUES(?,?,?,?,?) ON CONFLICT DO UPDATE SET hash=excluded.hash WHERE hash=excluded.hash`)
      for (const v of views) {
        if (!pin.run(project, path, v.id, v.version, v.manifestDigest).changes) throw Error('同版本视图内容不同')
      }
      const index = JSON.stringify(views)
      db.prepare('UPDATE view_catalog SET root=?,tree=?,views=? WHERE project=? AND path=?').run(root, tree, index, project, path)
      if (current?.views !== index) {
        db.prepare(`DELETE FROM view_previews WHERE project=? AND path=? AND runId IN (SELECT id FROM runs WHERE rowid<=?)`).run(project, path, generation)
      }
    } else {
      // Unadopted bytes cannot reserve a version for other work or resurrect a retired pin.
      const known = db.prepare('SELECT 1 FROM view_versions WHERE project=? AND path=? AND id=? AND version=?')
      views = views.filter(v => !known.get(project, path, v.id, v.version))
      if (views.length) db.prepare('INSERT OR IGNORE INTO view_previews VALUES(?,?,?,?,?,?)').run(runId, project, path, root, tree, JSON.stringify(views))
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function deliveryViews(db: DatabaseSync, art: Snapshot) {
  const origin = scope(db, art.runId)
  const entries = new Map<string, Entry & Tree & { source: 'project' | 'preview' }>()
  if (origin && origin.project === art.projectId && art.draft.projections?.length) {
    const rows = db.prepare(`SELECT root,tree,views,'project' source FROM view_catalog WHERE project=? AND path=?
      UNION ALL SELECT root,tree,views,'preview' FROM view_previews WHERE project=? AND path=? AND runId=? AND tree=?`)
      .all(origin.project, origin.path, origin.project, origin.path, art.runId, art.revision)
    for (const row of rows) for (const view of JSON.parse(String(row.views)) as Entry[]) {
      entries.set(view.id, { ...view, root: String(row.root), tree: String(row.tree), source: row.source as 'project' | 'preview' })
    }
  }
  return matchViews([...entries.values()], art.draft.projections)
}

export async function viewModule(dir: string, view: Entry & Tree) {
  const read = await fixedFiles(dir, view)
  const bytes = await read(`artifact-views/${view.id}/${view.entry}`)
  if (!bytes || moduleDigest(bytes) !== view.digest) throw Error('视图模块缺失或损坏')
  return bytes.toString()
}
