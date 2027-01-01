import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync, type BigIntStats } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'

export class IsolationError extends Error {}

// Pin identity before forking. The keeper checks the open file on both sides of the read.
function version(info: BigIntStats) {
  if (!info.isFile() || info.nlink !== 1n) throw Error('扩展入口必须是独立普通文件')
  return `${info.dev}:${info.ino}:${info.size}:${info.ctimeNs}`
}

export function selectEntry(path: string, index: number) {
  try {
    const source = path.replace(/^\/(tmp|var)\//, '/private/$1/')
    if (!isAbsolute(source) || !/\.[cm]?[jt]s$/.test(source) || realpathSync(source) !== source) throw Error('扩展入口无效')
    return JSON.stringify([source, version(lstatSync(source, { bigint: true }))])
  } catch { throw Error(`扩展隔离不可用：第 ${index + 1} 个扩展入口无效，请重新扫描`) }
}

function copyEntry(source: string, expected: string, target: string) {
  const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    function check() {
      if (version(fstatSync(fd, { bigint: true })) !== expected) throw Error('扩展入口已改变')
    }
    check()
    writeFileSync(target, readFileSync(fd), { mode: 0o400, flag: 'wx' })
    check()
  } finally { closeSync(fd) }
}

export function snapshotEntries(dir: string, selections: string[]) {
  const folders = new Map<string, string>()
  const copies = new Map<string, string>()
  return selections.map((selection, index) => {
    const existing = copies.get(selection)
    if (existing) return existing
    try {
      const [source, expected]: [string, string] = JSON.parse(selection)
      const parent = dirname(source)
      let folder = folders.get(parent)
      if (!folder) {
        folder = join(dir, String(index))
        mkdirSync(folder)
        folders.set(parent, folder)
      }
      const target = join(folder, basename(source))
      copyEntry(source, expected, target)
      copies.set(selection, target)
      return target
    } catch { throw new IsolationError(`第 ${index + 1} 个扩展入口无法安全复制，请重新扫描`) }
  })
}
