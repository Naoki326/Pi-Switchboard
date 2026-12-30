import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

export async function* sourceFiles(project: string, dir: string) {
  if (project === dir || project.startsWith(dir + sep)) throw Error('不能把 Switchboard 数据目录用作项目')
  const mac = process.platform === 'darwin'
  const git = async (...args: string[]) => (await exec(mac ? '/usr/bin/git' : 'git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd: project, ...(mac && { timeout: 30000, env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }),
  })).stdout
  let root = project
  while (dirname(root) !== root && !existsSync(join(root, '.git'))) root = dirname(root)
  const index = existsSync(join(root, '.git')) ? undefined : await mkdtemp(join(dir, 'source-'))
  let names: string
  try {
    if (index) await git('init', '--bare', '-q', index)
    names = await git(...index ? ['--git-dir=' + index, '--work-tree=' + project] : [],
      'ls-files', '-z', '--stage', '--cached', '--others', '--exclude-standard', '--', '.')
  } finally {
    if (index) await rm(index, { recursive: true })
  }
  for (const record of names.split('\0').filter(Boolean)) {
    // Only staged records have a mode, object ID and stage before the tab.
    const header = /^(\d{6}) [0-9a-f]{40,64} [0-3]\t/.exec(record)
    const mode = header?.[1] ?? '100644'
    const name = record.slice(header?.[0].length ?? 0)
    if (name.split('/').includes('..')) throw Error('项目文件路径无效')
    if (mode === '160000' || mode === '120000') throw Error(`开发副本暂不支持子模块或链接：${name}`)
    if (/(^|\/)(\.switchboard|\.scratch|\.pi|\.ssh|\.git|\.env(?:\..*)?|\.npmrc|auth\.json|[^/]+\.(pem|key|pfx))($|\/)/i.test(name)) continue
    const file = join(project, name)
    try {
      if ((await realpath(file)) !== file) throw Error(`请先检查项目中的链接：${name}`)
      if (file === dir || file.startsWith(dir + sep) || !(await stat(file)).isFile()) continue
      yield { name, data: await readFile(file), mode: mode === '100755' ? 0o755 : 0o644 }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}
