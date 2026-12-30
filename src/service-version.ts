import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'

// Keep the complete, post-merge software outside both the public repo and the
// disposable validation/backup trees. No business data, Git metadata or receipt.
type File = { data: Buffer; mode: number }
type Entry = [string, number, string]
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const archive = (project: string, version: string) => join(project,'.scratch/service-versions',version + '.json.gz')

function entry(name: string, file: File): Entry {
  return [name, file.mode, file.data.toString('base64')]
}

function files(root: string, prefix: string): Entry[] {
  const result: Entry[] = []
  for (const item of readdirSync(root, { withFileTypes: true })) {
    const path = join(root,item.name), name = prefix + '/' + item.name
    if (item.isDirectory()) result.push(...files(path,name))
    else if (item.isFile()) result.push(entry(name,{ data: readFileSync(path), mode: lstatSync(path).mode & 0o777 }))
    else throw Error('服务文件不是普通文件：' + name)
  }
  return result
}

function encode(entries: Entry[]) {
  return Buffer.from(JSON.stringify(entries.sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)))
}

export function saveSoftware(project: string, source: Map<string,File>, dist: string) {
  const bytes = encode([...Array.from(source, ([name,file]) => entry(name,file)), ...files(dist,'dist')])
  const version = digest(bytes)
  const path = archive(project,version)
  if (!lstatSync(path,{ throwIfNoEntry: false })) {
    mkdirSync(join(project,'.scratch/service-versions'),{ recursive:true })
    const temp = path + '.' + crypto.randomUUID()
    writeFileSync(temp,gzipSync(bytes),{ flag:'wx' })
    renameSync(temp,path)
  }
  return version
}

export function readSoftware(project: string, version: string): Entry[] {
  if (!/^[a-f0-9]{64}$/.test(version)) throw Error('服务版本编号无效')
  const path = archive(project,version)
  if (!lstatSync(path).isFile()) throw Error('没有完整服务快照')
  const bytes = gunzipSync(readFileSync(path))
  if (digest(bytes) !== version) throw Error('服务快照内容不一致')
  return JSON.parse(bytes.toString())
}

// Avoid decompressing every archive on every desk refresh. Never carry a
// cached verification across a file change or a process restart.
function stamp(path: string) {
  const stat = lstatSync(path,{ bigint:true })
  return `${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`
}

export function softwareEvidence(project: string) {
  const verified = new Map<string,string>()
  return (version: string) => {
    try {
      const key = stamp(archive(project,version))
      if (verified.get(version) !== key) {
        readSoftware(project,version)
        verified.set(version,key)
      }
      return true
    } catch { return false }
  }
}

// Node has loaded its modules at startup, but static files are read on demand.
// Verify the whole snapshot now, then invalidate if the serving assets change.
export function verifySoftware(project: string, version: string) {
  const dist = join(project,'dist')
  const assets = () => JSON.stringify(readdirSync(dist).map(name => [name,stamp(join(dist,name))]))
  try {
    const initial = assets()
    const actual = [...files(join(project,'src'),'src'), ...files(dist,'dist')]
    for (const [name] of readSoftware(project,version)) {
      if (name.startsWith('src/') || name.startsWith('dist/')) continue
      const path = join(project,name), stat = lstatSync(path)
      if (!stat.isFile()) return
      actual.push(entry(name,{ data: readFileSync(path), mode: stat.mode & 0o777 }))
    }
    if (digest(encode(actual)) !== version) return
    return () => {
      try { return assets() === initial } catch { return false }
    }
  } catch { return }
}
