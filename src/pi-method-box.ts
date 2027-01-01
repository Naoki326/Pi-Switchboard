import { lstatSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { openMethodPackage, readMethodResource, type MethodPackage } from './method-package.ts'

export type MethodSnapshot = {
  entry: string
  worker?: string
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
    const path = relative(root, full)
    if (item.isDirectory()) directories.push(path)
    else files.push({ path, mode: lstatSync(full).mode & 0o111, bytes: readMethodResource(pkg, path) })
  }
  const declared = new Set(Object.values(requirements ?? {}).flatMap(needs => needs.worker ?? []))
  const candidate = declared.size ? [...declared][0] : join(dirname(entry), 'worker.md')
  const worker = declared.size <= 1 && files.some(file => file.path === candidate) ? candidate : undefined
  return { entry, files, directories, worker }
}
