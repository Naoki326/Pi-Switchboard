import { spawn } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

const profile = `
(version 1)
(deny default)
(import "dyld-support.sb")
(allow process-fork)
(allow process-exec file-read* file-map-executable
  (subpath (param "TOOLS"))
  (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/lib") (subpath "/System/Library"))
(allow file-read* file-write* (literal "/dev/null"))
(allow process-exec file-read* file-write* file-map-executable (subpath (param "WORK")))
`

function initFailure(cause: unknown): never {
  throw Error(`沙盒初始化失败：${cause instanceof Error ? cause.message : cause}`, { cause })
}

// File operations also run under Seatbelt: never follow project links on the host.
export async function macosSandbox(work: string, tools: string) {
  if (process.platform !== 'darwin') throw Error('沙盒初始化失败：需要 macOS')
  const root = resolve(work)
  const [parent, bin] = await Promise.all([realpath(dirname(root)), realpath(tools)]).catch(initFailure)
  const cwd = join(parent, basename(root))
  if ((await lstat(cwd).catch(initFailure)).isSymbolicLink()) initFailure('可写副本不能是链接')
  const [workPath, toolPath] = [cwd, bin].map(path => path.normalize('NFD').toLowerCase() + '/')
  if (cwd === '/' || bin === '/' || workPath.startsWith(toolPath) || toolPath.startsWith(workPath)) {
    throw Error('沙盒初始化失败：共享工具与可写副本目录重叠')
  }
  function command(script: string, args: string[] = [], input: string | Buffer = '') {
    return new Promise<{ code: number; text: string }>((resolve, reject) => {
      const child = spawn('/usr/bin/sandbox-exec', [
        '-D', `WORK=${cwd}`, '-D', `TOOLS=${bin}`, '-p', profile,
        '/bin/bash', '--noprofile', '--norc', '-c', script, 'work', ...args,
      ], {
        cwd, detached: true,
        env: { PWD: cwd, HOME: cwd, TMPDIR: cwd, PATH: `/bin:/usr/bin:${bin}`, LANG: 'en_US.UTF-8' },
      })
      const output: Buffer[] = []
      child.stdout.on('data', data => output.push(data))
      child.stderr.on('data', data => output.push(data))
      child.stdin.on('error', reject).end(input)
      const timer = setTimeout(() => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') reject(error)
        }
        reject(Error('沙盒命令超时（5 秒）'))
      }, 5000)
      child.on('error', reject)
      child.on('close', code => {
        clearTimeout(timer)
        resolve({ code: code ?? 1, text: Buffer.concat(output).toString() })
      })
    })
  }
  // Check profile loading and shell startup before accepting a project command.
  const probe = await command('printf ready').catch(initFailure)
  if (probe.code !== 0 || probe.text !== 'ready') initFailure(probe.text || `沙盒退出 ${probe.code}`)

  async function file(script: string, path: string, input?: string | Buffer) {
    const { code, text } = await command(script, [path], input)
    if (code) throw Error(text || `沙盒文件操作失败：${code}`)
    return text
  }
  return {
    command: (script: string) => command(script),
    read: (path: string) => file('cat -- "$1"', path),
    async write(path: string, data: string | Buffer) { await file('cat > "$1"', path, data) },
  }
}
