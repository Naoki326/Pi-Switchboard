import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { join, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { moduleDigest, packageLimit, parseViewIndex, parseViewManifest, validateViewPackage, type View } from './view-package.ts'

export type Local = View & { manifestDigest: string; source: 'local' }
const bytes = new WeakMap<Local, Buffer>()
export const localModule = (view: Local) => bytes.get(view)?.toString()
const invalid = '项目视图目录无法核验，请检查索引、清单、版本和文件。'

async function regular(file: string, optional = false) {
  const info = await lstat(file).catch(e => {
    if (!optional || e.code !== 'ENOENT') throw e
  })
  if (!info) return
  if (!info.isFile() || info.nlink !== 1 || info.size > packageLimit || await realpath(file) !== file) throw Error()
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const current = await handle.stat()
    if (current.dev !== info.dev || current.ino !== info.ino || current.size !== info.size || !current.isFile()) throw Error()
    const buffer = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== info.size) throw Error()
    return buffer.subarray(0, offset)
  } finally { await handle.close() }
}

// Only the registered project's explicit index, manifests and pinned entries. No traversal or imports.
export async function localViews(db: DatabaseSync, dir: string, project: number, path: string, requested?: string) {
  const views: Local[] = [], issues: string[] = []
  const base = join(path, 'artifact-views')
  try {
    if (base === dir || base.startsWith(dir + sep) || dir.startsWith(base + sep)) throw Error()
    const index = await regular(join(base, 'index.json'), true)
    const history = db.prepare('SELECT id,version,hash FROM view_local_sources WHERE project=? AND path=?').all(project, path)
    const seen = new Map(history.map(row => [String(row.id), row]))
    if (!index) {
      if (seen.size && (await lstat(path)).isDirectory()) return { issues, listed: new Set<string>(), seen }
      return { issues }
    }
    const pins = parseViewIndex(index)
    const known = db.prepare('SELECT hash FROM view_versions WHERE project=? AND path=? AND id=? AND version=?')
    for (const pin of pins) {
      try {
        const folder = join(base, pin.id)
        const file = (await regular(join(folder, 'manifest.json')))!
        const manifestDigest = moduleDigest(file)
        const view = parseViewManifest(pin, file)
        const module = (await regular(join(folder, view.entry)))!
        if (file.length + module.length > packageLimit || moduleDigest(module) !== pin.digest) throw Error()
        const row = known.get(project, path, pin.id, pin.version)
        const previous = seen.get(pin.id)
        const pinned = row ?? (previous?.version === pin.version ? previous : undefined)
        if (pinned && pinned.hash !== manifestDigest) throw Error()
        if (!pinned) await validateViewPackage(pin, file, module)
        const local = { ...view, manifestDigest, source: 'local' as const }
        if (requested === view.id) bytes.set(local, module)
        views.push(local)
      } catch { issues.push(pin.id + '：视图文件、版本或摘要不符，请检查项目包。') }
    }
    const latest = await regular(join(base, 'index.json'))
    if (!latest?.equals(index)) throw Error()
    // Discovery is not publication. Never reserve an author's version in view_versions.
    const changed = views.filter(v => seen.get(v.id)?.hash !== v.manifestDigest)
    if (changed.length) {
      const remember = db.prepare(`INSERT INTO view_local_sources VALUES(?,?,?,?,?)
        ON CONFLICT DO UPDATE SET version=excluded.version,hash=excluded.hash WHERE hash=?`)
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const v of changed) {
          const result = remember.run(project, path, v.id, v.version, v.manifestDigest, seen.get(v.id)?.hash ?? v.manifestDigest)
          if (!result.changes) throw Error()
        }
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }
    return { views, issues, listed: new Set(pins.map(p => p.id)), seen }
  } catch { return { issues: [invalid] } }
}
