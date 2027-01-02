import { lstatSync, readdirSync } from 'node:fs'
import { dirname, join, posix, relative, sep } from 'node:path'
import { openMethodPackage, readMethodResource, type MethodPackage } from './method-package.ts'

export type WorkerFile = { worker?: string; workerError?: never } | { worker?: never; workerError: string }

export type MethodSnapshot = WorkerFile & {
  entry: string
  files: { path: string; bytes: Buffer; mode: number }[]
  directories: string[]
}

// Only verified bytes cross the keeper pipe. Never ask the keeper to walk a host directory.
export function methodSnapshot(pkg: MethodPackage): MethodSnapshot {
  const { root, entry, requirements } = openMethodPackage(dirname(dirname(pkg.root)), pkg.revision)
  if (pkg.root !== root || pkg.entry !== entry) throw Error('Pi 方法包入口与修订不符')
  const files: MethodSnapshot['files'] = []
  const directories: string[] = []
  for (const item of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const full = join(item.parentPath, item.name)
    const path = relative(root, full).split(sep).join('/')
    if (item.isDirectory()) directories.push(path)
    else files.push({ path, mode: lstatSync(full).mode & 0o111, bytes: readMethodResource(pkg, path) })
  }
  const snapshot = { entry, files, directories }
  const declared = Object.entries(requirements ?? {}).flatMap(([book, { worker }]) => worker ? [{ book, worker }] : [])
  const paths = new Set(declared.map(d => d.worker))
  const worker = declared[0]?.worker ?? posix.join(posix.dirname(entry), 'worker.md')
  const multiline = /[\r\n\u2028\u2029]/.test(worker)
  if (paths.size <= 1 && !multiline && files.some(file => file.path === worker)) return { ...snapshot, worker }
  if (!declared.length) return snapshot
  const problem = paths.size > 1 ? '冲突' : multiline ? '路径跨行' : '缺失'
  const details = declared.map(d => `${JSON.stringify(d.book)} 指定 ${JSON.stringify(d.worker)}`).join('；')
  return { ...snapshot, workerError: `工作者约定${problem}：${details}` }
}
