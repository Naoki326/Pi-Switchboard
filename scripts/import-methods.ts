import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { registerMethods } from '../src/method-catalog.ts'
import { readMethodSources, type MethodSource } from '../src/method-package.ts'

function contains(parent: string, path: string) {
  return parent === sep || (path + sep).startsWith(parent + sep)
}

function absolutePath(path: string) {
  if (!isAbsolute(path) || lstatSync(resolve(path)).isSymbolicLink()) throw Error('须用绝对路径，不能用链接')
  return realpathSync.native(resolve(path))
}

function workbench(path: string, home: string, agent: string) {
  const dir = absolutePath(path)
  if (!lstatSync(dir).isDirectory() || contains(dir, home) || contains(agent, dir)) {
    throw Error('须指定独立工作台数据目录')
  }
  for (const name of ['writer.sqlite', 'methods.json', 'method-packages']) {
    const stat = lstatSync(join(dir, name), { throwIfNoEntry: false })
    if (stat && (name === 'method-packages' ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
      throw Error(`工作台 ${name} 类型不符或是链接`)
    }
  }
  return dir
}

function replace([mode, data, ...pairs]: string[]) {
  if (mode !== '--replace' || !data || !pairs.length || pairs.length % 2) {
    throw Error('用法：node scripts/import-methods.ts --replace 数据目录 公开包目录 来源.json [公开包目录 来源.json ...]')
  }
  const home = realpathSync.native(homedir())
  const pi = getAgentDir()
  const agent = existsSync(pi) ? realpathSync.native(pi) : resolve(pi)
  const dir = workbench(data, home, agent)
  const paths = pairs.map(absolutePath)
  if (paths.some(path => [dir, home, agent].some(other => contains(path, other) || contains(other, path)))) {
    throw Error('公开包和来源清单须独立于工作台、用户主目录和 Pi 配置树')
  }
  const sources: MethodSource[] = []
  for (let i = 0; i < paths.length; i += 2) {
    sources.push(...readMethodSources(paths[i], paths[i + 1]))
  }
  const writer = new DatabaseSync(join(dir, 'writer.sqlite'))
  try {
    writer.exec('BEGIN EXCLUSIVE')
    return registerMethods(dir, sources)
  } finally { writer.close() }
}

try {
  console.log(JSON.stringify(replace(process.argv.slice(2))))
} catch (error) {
  let reason = error instanceof Error ? error.message : '无法导入'
  if (error instanceof SyntaxError) reason = '来源清单不是有效的 JSON'
  if (error instanceof Error && 'errcode' in error && error.errcode === 5) reason = '工作台正被占用，待服务退出后再导入'
  console.error('未替换方法清单：' + reason)
  process.exitCode = 1
}
