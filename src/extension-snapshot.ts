import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync, type BigIntStats } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'

export class IsolationError extends Error {}

export type PinnedFile = { source: string; version: string }
export type ExtensionEntry = { entry: PinnedFile; dependencies: PinnedFile[] }

// Pin identity before forking. The keeper checks the open file on both sides of the read.
function version(info: BigIntStats) {
  if (!info.isFile() || info.nlink !== 1n) throw Error('扩展入口必须是独立普通文件')
  return `${info.dev}:${info.ino}:${info.size}:${info.ctimeNs}`
}

export function pinFile(path: string): PinnedFile {
  const source = process.platform === 'darwin' ? path.replace(/^\/(tmp|var)\//, '/private/$1/') : path
  if (!isAbsolute(source) || realpathSync(source) !== source) throw Error('扩展路径无效')
  return { source, version: version(lstatSync(source, { bigint: true })) }
}

export function selectEntry(path: string | ExtensionEntry, index: number) {
  try {
    const selection = typeof path === 'string' ? { entry: pinFile(path), dependencies: [] } : path
    if (!/\.[cm]?[jt]s$/.test(selection.entry.source)) throw Error('扩展入口无效')
    if (process.platform !== 'win32') return selection
    // DrvFS does not preserve Win32 dev/ino. Pin bytes on the selecting side;
    // the Linux keeper must independently pin the translated file and match them.
    const portable = (file: PinnedFile) => ({ source: file.source, version: digest(readPinnedFile(file)) })
    return { entry: portable(selection.entry), dependencies: selection.dependencies.map(portable) }
  } catch { throw Error(`扩展隔离不可用：第 ${index + 1} 个扩展入口无效，请重新扫描`) }
}

export function readPinnedFile(file: PinnedFile) {
  if (realpathSync(file.source) !== file.source) throw Error('扩展路径已改变')
  const fd = openSync(file.source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    function check() {
      if (version(fstatSync(fd, { bigint: true })) !== file.version) throw Error('扩展入口已改变')
    }
    check()
    const bytes = readFileSync(fd)
    check()
    return bytes
  } finally { closeSync(fd) }
}

function digest(bytes: Buffer) {
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex')
}

function snapshotBytes(file: PinnedFile) {
  if (!file.version.startsWith('sha256:')) return readPinnedFile(file)
  const bytes = readPinnedFile(pinFile(file.source))
  if (digest(bytes) !== file.version) throw Error('WSL 扩展入口已改变')
  return bytes
}

export function snapshotEntries(dir: string, selections: ExtensionEntry[]) {
  const folders = new Map<string, string>()
  const copies = new Map<string, string>()
  return selections.map((selection, index) => {
    try {
      const { entry, dependencies } = selection
      const parent = dirname(entry.source)
      const folder = folders.get(parent) ?? join(dir, String(index))
      folders.set(parent, folder)
      for (const file of [entry, ...dependencies]) {
        const name = relative(parent, file.source)
        if (name.startsWith(`..${sep}`) || isAbsolute(name) || !/\.[cm]?[jt]s$/.test(name)) throw Error('扩展路径无效')
        const target = join(folder, name)
        if (copies.get(target) === file.version) continue
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, snapshotBytes(file), { mode: 0o400, flag: 'wx' })
        copies.set(target, file.version)
      }
      return join(folder, basename(entry.source))
    } catch { throw new IsolationError(`第 ${index + 1} 个扩展入口无法安全复制，请重新扫描`) }
  })
}
