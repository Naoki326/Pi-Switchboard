import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type Retention = { backupDays: number | null; failedDays: number | null }
export const day = 86_400_000
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const parts = ['source','validation','dist','integration-index']
const backupParts = ['.switchboard','dist','files.json','source']
type Entry = { bytes: number; stamp: string; safe: boolean }
export type Candidate = { key: string; bytes: number; stamp: string; manual: boolean }

// Never traverse a link, including a junction at the root of a managed area.
// Missing roots are normal on a fresh installation.
async function children(dir: string) {
  try {
    if (relative(dir, await realpath(dir))) throw Error('存储目录指向其他位置，已停止')
    return (await readdir(dir)).sort()
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
}
async function measure(path: string): Promise<Entry> {
  const hash = createHash('sha256')
  let bytes = 0, safe = true
  async function visit(file: string, stat: import('node:fs').Stats) {
    hash.update(JSON.stringify([relative(path,file),stat.dev,stat.ino,stat.size,stat.mtimeMs]))
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      const names = (await readdir(file)).sort()
      const entries = await Promise.all(names.map(name => lstat(join(file,name))))
      for (const [i,name] of names.entries()) await visit(join(file,name),entries[i])
    } else if (stat.isFile()) bytes += stat.size
    else safe = false
  }
  await visit(path,await lstat(path))
  return { bytes, stamp: hash.digest('hex'), safe }
}

// A directory name alone is not proof that a backup can restore this service.
// Only release-worker's snapshots contain this exact switching record.
async function validBackup(path: string, id: string, revision: string) {
  try {
    const files = JSON.parse(await readFile(join(path,'files.json'),'utf8'))
    if (!Array.isArray(files) || !files.every(file => typeof file === 'string')) return false
    for (const name of ['index.html','app.js','app.css']) {
      const file = await lstat(join(path,'dist',name))
      if (!file.isFile() || !file.size) return false
    }
    const db = new DatabaseSync(join(path,'.switchboard','board.sqlite'), { readOnly: true })
    try {
      return !!db.prepare("SELECT 1 FROM releases WHERE id=? AND revision=? AND status='switching'").get(id,revision)
        && db.prepare('PRAGMA quick_check').get()?.quick_check === 'ok'
    } finally { db.close() }
  } catch { return false }
}

export async function inventory(db: DatabaseSync, project: string, policy: Retention, initial: number, now: number) {
  const scratch = join(project,'.scratch')
  const development = join(project,'.switchboard','development')
  const releases = join(scratch,'releases'), backups = join(scratch,'backups')
  const known = new Map(db.prepare('SELECT rowid,id,status,revision,updatedAt,message FROM releases ORDER BY rowid DESC').all()
    .filter(row => uuid.test(String(row.id))).map(row => [String(row.id),row]))
  const projects = db.prepare('SELECT path FROM project_resources WHERE removed=0').all().map(row => String(row.path))
  const candidates: Candidate[] = []
  const expired = (days: number | null, time: string) => days !== null && (now - Date.parse(time)) / day >= days
  function include(path: string, entry: Entry, manual = false) {
    if (!entry.safe || projects.some(root => {
      const rel = relative(path,root)
      return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
    })) return
    candidates.push({ key: relative(project,path), bytes: entry.bytes, stamp: entry.stamp, manual })
  }
  const totals = { development: 0, releases: 0, backups: 0, protectedBackups: 0 }
  for (const dir of await children(development)) totals.development += (await measure(join(development,dir))).bytes
  for (const id of await children(releases)) {
    const dir = join(releases,id), row = known.get(id)
    if (!(await lstat(dir)).isDirectory()) continue
    const success = row?.status === 'succeeded'
    const failed = row && ['conflict','failed','rolled_back'].includes(String(row.status)) &&
      !String(row.message).includes('实际上线状态待核对') && expired(policy.failedDays, String(row.updatedAt))
    for (const name of await children(dir)) {
      const path = join(dir,name), entry = await measure(path)
      totals.releases += entry.bytes
      if (row && (success || failed) && parts.includes(name)) include(path, entry, success && Number(row.rowid) <= initial)
    }
  }
  const verified = new Map<string,Entry>()
  for (const name of await children(backups)) {
    const path = join(backups,name), entry = await measure(path)
    totals.backups += entry.bytes
    totals.protectedBackups++
    if (policy.backupDays === null || !name.startsWith('release-') || !entry.safe) continue
    const id = name.slice(8), row = known.get(id)
    if (row?.status !== 'succeeded' || !(await lstat(path)).isDirectory()) continue
    const names = await children(path)
    if (!names.includes('dist') || !names.includes('files.json') || names.some(n => !backupParts.includes(n))) continue
    if (await validBackup(path,id,String(row.revision))) verified.set(id,entry)
  }
  let protectedLatest = false
  for (const [id,row] of known) {
    const entry = verified.get(id)
    if (!entry) continue
    if (!protectedLatest) { protectedLatest = true; continue }
    if (!expired(policy.backupDays,String(row.updatedAt))) continue
    const count = candidates.length
    include(join(backups,'release-' + id),entry)
    if (count < candidates.length) totals.protectedBackups--
  }
  return { totals, candidates }
}

// Only pass candidates from the fresh inventory, never a path from an API or a saved preview.
export async function removeCandidate(project: string, candidate: Candidate) {
  const path = join(project,candidate.key)
  if (relative(path,await realpath(path))) throw Error('清理目标已改变，请重新扫描')
  const current = await measure(path)
  if (!current.safe || current.stamp !== candidate.stamp) throw Error('文件已改变，请重新扫描')
  await rm(path, { recursive: true })
}
