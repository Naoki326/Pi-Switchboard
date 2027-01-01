import { execFile } from 'node:child_process'
import type { DatabaseSync } from 'node:sqlite'
import { historyPath, revisionFor } from '../versions.ts'
import { localModule, localViews, type Local } from './local-views.ts'
import { legacyInput } from './legacy-view.ts'
import type { Snapshot } from './store.ts'
import { matchViews, moduleDigest, packageLimit, parseViewIndex, parseViewManifest, validateViewPackage, ViewPackageError, type View } from './view-package.ts'

type Tree = { root: string; tree: string }
type Entry = View & { manifestDigest: string }
const indexPath = 'artifact-views/index.json'

async function fixedFiles(dir: string, { root, tree }: Tree, ref?: string) {
  if (!/^[a-f0-9]{40}$/.test(tree)) throw Error('视图树无效')
  const cwd = await historyPath(dir, root)
  function git(args: string[], input = '', maxBuffer = packageLimit) {
    return new Promise<Buffer>((resolve, reject) => {
      const child = execFile('git', ['--git-dir=.', '--literal-pathspecs', ...args], {
        cwd, encoding: 'buffer', maxBuffer, timeout: 5000, windowsHide: true,
        env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
      }, (error, stdout) => error ? reject(error) : resolve(stdout))
      child.stdin!.on('error', reject).end(input)
    })
  }
  if (ref && (await git(['rev-parse', '--verify', `refs/snapshots/${ref}`])).toString().trim() !== tree) throw Error('视图树与固定版本不符')
  return async (paths: string[]) => {
    const files = new Map<string, Buffer>()
    if (!paths.length) return files
    const expected = new Set(paths)
    const listing = await git(['ls-tree', '-lz', tree, '--', ...paths])
    if (!listing.length) return files
    if (listing.at(-1) !== 0) throw Error('视图文件无效')
    const entries = listing.toString().slice(0, -1).split('\0').map(line => {
      const match = /^100(?:644|755) blob ([a-f0-9]{40}) +(\d+)\t(.+)$/.exec(line)
      if (!match || !expected.delete(match[3]) || Number(match[2]) > packageLimit) throw Error('视图文件无效')
      const [, oid, size, path] = match
      return { oid, path, size: Number(size), header: Buffer.from(`${oid} blob ${size}\n`) }
    })
    // Split large batches by bytes, not by the number of small packages.
    for (let i = 0; i < entries.length;) {
      let length = 0, input = ''
      const first = i
      while (i < entries.length && length < 8 * packageLimit) {
        const { oid, header, size } = entries[i++]
        length += header.length + size + 1
        input += oid + '\n'
      }
      const batch = await git(['cat-file', '--batch'], input, length)
      if (batch.length !== length) throw Error('视图文件长度不符')
      let offset = 0
      for (const { header, path, size } of entries.slice(first, i)) {
        const start = offset + header.length
        if (!batch.subarray(offset, start).equals(header) || batch[start + size] !== 10) throw Error('视图文件无效')
        files.set(path, batch.subarray(start, start + size))
        offset = start + size + 1
      }
    }
    return files
  }
}

async function workspaceIndex(dir: string, fixed: Tree, ref?: string) {
  const read = await fixedFiles(dir, fixed, ref)
  const index = (await read([indexPath])).get(indexPath)
  return { read, pins: index ? parseViewIndex(index) : [] }
}

async function workspaceViews(index: Awaited<ReturnType<typeof workspaceIndex>>, previous: Entry[] = []) {
  if (!index.pins.length) return []
  const { read } = index
  const pins = index.pins.map(pin => ({ pin, folder: `artifact-views/${pin.id}/` }))
  const manifests = await read(pins.map(({ folder }) => folder + 'manifest.json'))
  const packages = pins.map(({ pin, folder }) => {
    const manifest = manifests.get(folder + 'manifest.json')
    if (!manifest) throw new ViewPackageError(`${pin.id} 缺少 manifest.json`)
    const view = parseViewManifest(pin, manifest)
    return { pin, manifest, view, path: folder + view.entry }
  })
  const modules = await read(packages.map(p => p.path))
  const validated = new Map(previous.map(v => [v.manifestDigest, v.digest]))
  const views: Entry[] = []
  for (const { pin, manifest, view, path } of packages) {
    const module = modules.get(path)
    if (!module) throw new ViewPackageError(`${pin.id} 缺少视图模块`)
    const manifestDigest = moduleDigest(manifest)
    const digest = validated.get(manifestDigest)
    if (!digest || digest !== moduleDigest(module)) await validateViewPackage(pin, manifest, module)
    views.push({ ...view, manifestDigest })
  }
  return views
}

export function installCatalog(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS view_catalog(
    project INTEGER, path TEXT, generation INTEGER, root TEXT, tree TEXT, views TEXT,
    PRIMARY KEY(project,path)) STRICT;
    CREATE TABLE IF NOT EXISTS view_local_sources(
      project INTEGER, path TEXT, id TEXT, version TEXT, hash TEXT, PRIMARY KEY(project,path,id)) STRICT;
    CREATE TABLE IF NOT EXISTS view_versions(
      project INTEGER, path TEXT, id TEXT, version TEXT, hash TEXT, PRIMARY KEY(project,path,id,version)) STRICT;
    CREATE TABLE IF NOT EXISTS view_previews(
      runId TEXT PRIMARY KEY, project INTEGER, path TEXT, root TEXT, tree TEXT, views TEXT) STRICT;`)
}

function scope(db: DatabaseSync, runId: string) {
  return db.prepare(`SELECT p.id project,p.path,r.rowid generation,r.taskId FROM runs r JOIN tasks t ON t.id=r.taskId
    JOIN run_sources p ON p.id=t.projectId AND p.runId=r.id WHERE r.id=?`).get(runId)
}

export async function checkedViews(db: DatabaseSync, dir: string, runId: string) {
  const origin = scope(db, runId)
  const fixed = origin && revisionFor(db, runId, Number(origin.taskId))
  if (!origin || !fixed) throw new ViewPackageError('无法核实本次项目版本')
  const views = await workspaceViews(await workspaceIndex(dir, fixed))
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
  const cached = db.prepare(`SELECT views FROM view_catalog WHERE project=? AND path=? AND root=? AND tree=?
    AND generation=(SELECT rowid FROM runs WHERE id=view_catalog.root)`).get(origin.project, origin.path, fixed.root, fixed.tree)
  const views: Entry[] = cached ? JSON.parse(String(cached.views)) : await workspaceViews(await workspaceIndex(dir, fixed))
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
  let previous: Entry[] = []
  if (source === 'project') {
    if (root !== runId || tree !== fixed.base) return
    // The generation fences older starts. Only a committed start owns the root.
    const reserved = db.prepare(`INSERT INTO view_catalog VALUES(?,?,?,NULL,NULL,'[]')
      ON CONFLICT(project,path) DO UPDATE SET generation=excluded.generation
      WHERE generation < excluded.generation OR (generation = excluded.generation AND root IS NOT ?)
      RETURNING views`).get(project, path, generation, root)
    if (!reserved) return
    previous = JSON.parse(String(reserved.views))
  } else if (tree === source.startingTree) return
  const index = await workspaceIndex(dir, fixed, source === 'project' ? 'base' : `${runId}/${tree}`)
  if (source !== 'project') {
    const views = await workspaceViews(index)
    const { pins } = await workspaceIndex(dir, { root, tree: source.startingTree })
    const changed = views.filter(v => !pins.some(p => p.id === v.id && p.version === v.version && p.digest === v.digest))
    if (changed.length) commit(changed, 'preview')
    return
  }
  try {
    commit(await workspaceViews(index, previous), 'project')
  } catch (error) {
    const listed = new Set(index.pins.map(p => p.id))
    const retained = previous.filter(v => listed.has(v.id))
    if (retained.length !== previous.length) commit(retained, 'withdraw')
    throw error
  }

  function commit(views: Entry[], mode: 'project' | 'withdraw' | 'preview') {
    db.exec('BEGIN IMMEDIATE')
    try {
      const current = db.prepare('SELECT generation,root,views FROM view_catalog WHERE project=? AND path=?').get(project, path)
      const owner = scope(db, runId)
      if (owner?.project !== project || owner.path !== path || Number(current?.generation ?? 0) > Number(generation)
        || (mode !== 'preview' && current?.root === root)) {
        db.exec('ROLLBACK')
        return
      }
      if (mode === 'preview') {
        const known = db.prepare('SELECT 1 FROM view_versions WHERE project=? AND path=? AND id=? AND version=?')
        views = views.filter(v => !known.get(project, path, v.id, v.version))
        if (views.length) db.prepare('INSERT OR IGNORE INTO view_previews VALUES(?,?,?,?,?,?)').run(runId, project, path, root, tree, JSON.stringify(views))
      } else {
        const data = JSON.stringify(views)
        if (mode === 'project') {
          const pin = db.prepare(`INSERT INTO view_versions VALUES(?,?,?,?,?) ON CONFLICT DO UPDATE SET hash=excluded.hash WHERE hash=excluded.hash`)
          for (const v of views) {
            if (!pin.run(project, path, v.id, v.version, v.manifestDigest).changes) throw Error('同版本视图内容不同')
          }
          db.prepare('UPDATE view_catalog SET root=?,tree=?,views=? WHERE project=? AND path=?').run(root, tree, data, project, path)
        } else {
          db.prepare('UPDATE view_catalog SET views=? WHERE project=? AND path=?').run(data, project, path)
        }
        if (current?.views !== data) {
          db.prepare(`DELETE FROM view_previews WHERE project=? AND path=? AND runId IN (SELECT id FROM runs WHERE rowid<=?)`).run(project, path, generation)
        }
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}

type Fixed = Entry & Tree & { source: 'project' | 'preview' }
type Available = Fixed | Local

export async function deliveryViews(db: DatabaseSync, dir: string, art: Snapshot & { kind: 'legacy' | 'snapshot' }, requested?: string) {
  const origin = scope(db, art.runId)
  const entries = new Map<string, Available>()
  const issues: string[] = []
  if (origin && art.projectId !== null && origin.project === art.projectId) {
    const current = await localViews(db, dir, art.projectId, String(origin.path), requested)
    const owner = scope(db, art.runId)
    if (owner?.project === origin.project && owner.path === origin.path) {
      issues.push(...current.issues)
      const rows = db.prepare(`SELECT root,tree,views,'project' source FROM view_catalog WHERE project=? AND path=?
        UNION ALL SELECT root,tree,views,'preview' FROM view_previews WHERE project=? AND path=? AND runId=? AND tree=?`)
        .all(origin.project, origin.path, origin.project, origin.path, art.runId, art.revision)
      const withdrawn = new Set(current.seen?.keys())
      for (const row of rows) for (const view of JSON.parse(String(row.views)) as Entry[]) {
        if (row.source === 'project') withdrawn.add(view.id)
        if (current.listed && withdrawn.has(view.id) && !current.listed.has(view.id)) continue
        entries.set(view.id, { ...view, root: String(row.root), tree: String(row.tree), source: row.source as Fixed['source'] })
      }
      for (const view of current.views ?? []) {
        if (entries.get(view.id)?.source !== 'preview') entries.set(view.id, view)
      }
      if (issues.length) for (const view of entries.values()) {
        if (view.source === 'project') issues.push(view.name + '：沿用已核验版本 ' + view.version + '。')
      }
    }
  }
  const available = [...entries.values()]
  const legacy = art.kind === 'legacy'
  const result = matchViews(available, art.draft.projections)
  const alternatives: Available[] = []
  for (const view of available) {
    if (result.views.includes(view)) continue
    let reason = legacy ? '该视图不支持旧报告' : '作品没有匹配的数据格式'
    if (view.apiMajor !== 1 || view.requiredFeatures.length) reason = '工作台不支持此版本所需的接口'
    else if (legacy && view.legacyJson) {
      if (legacyInput(art.draft, view.legacyJson)) {
        result.views.push(view)
        result.matches.push({ projection: 0, selected: view.id, ids: [view.id] })
        continue
      }
      alternatives.push(view)
      reason = '原稿缺少有效的「' + view.legacyJson.array + '」列表或配套字段'
    }
    issues.push(view.name + '：本版不适用，' + reason + '。')
  }
  return { ...result, issues, alternatives }
}

export async function viewModule(dir: string, view: Available) {
  if (view.source === 'local') return localModule(view)
  const read = await fixedFiles(dir, view)
  const path = `artifact-views/${view.id}/${view.entry}`
  const bytes = (await read([path])).get(path)
  if (!bytes || moduleDigest(bytes) !== view.digest) throw Error('视图模块缺失或损坏')
  return bytes.toString()
}
