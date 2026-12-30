import { readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

function local(path: string) {
  return process.platform === 'win32' ? /^[a-z]:[\\/]/i.test(path) : isAbsolute(path)
}

export function projectRoot(input: string): string {
  if (!local(input)) throw Error('请选择本机目录的绝对路径')
  try {
    const path = realpathSync.native(input)
    if (local(path) && statSync(path).isDirectory()) return path
  } catch {
    throw Error('目录不存在或无法访问')
  }
  throw Error('所选路径不是本机目录')
}

export function browse(input: string): { path: string; parent: string | null; folders: string[] } {
  const path = projectRoot(input || process.cwd())
  const parent = dirname(path)
  try {
    const folders = readdirSync(path, { withFileTypes: true })
      .filter(entry => entry.isDirectory()).map(entry => join(path, entry.name)).sort()
    return { path, parent: parent === path ? null : parent, folders }
  } catch {
    throw Error('无法读取目录内容')
  }
}
