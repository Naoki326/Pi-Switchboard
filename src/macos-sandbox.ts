import { execFileSync, spawn } from 'node:child_process'
import type { Duplex } from 'node:stream'
import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

const profile = `
(version 1)
(deny default)
(import "dyld-support.sb")
(allow process-fork)
(allow signal (target same-sandbox))
(allow sysctl-read (sysctl-name-prefix "hw.pagesize") (sysctl-name "hw.machine")
  (sysctl-name "kern.ostype") (sysctl-name "kern.osrelease") (sysctl-name "kern.version")
  (sysctl-name "kern.hostname") (sysctl-name "kern.osversion"))
(allow network-bind network-inbound (local unix-socket (path-literal (param "PAGE"))))
(allow network-outbound (remote unix-socket (path-literal (param "PAGE"))))
(allow process-exec file-read* file-map-executable
  (subpath (param "TOOLS"))
  (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/lib") (subpath "/System/Library"))
(allow file-read* file-write* (literal "/dev/null"))
(allow process-exec file-read* file-write* file-map-executable (subpath (param "WORK")))
`

// The control socket is inherited only by this sandbox's reaper, never the script.
// Seatbelt rechecks membership when signalling, even if a sampled PID was reused.
const supervise = `
/bin/bash --noprofile --norc -c '
  while read -r pid; do
    if [[ $pid =~ ^[1-9][0-9]*$ && $pid != $$ ]]; then kill -KILL "$pid"; fi
  done
' <&3 3<&- >/dev/null 2>&1 &
exec /bin/bash --noprofile --norc -c "$@" 3<&-
`

// A snapshot finds live descendants across setsid(), not already reparented orphans.
function tree(root: number) {
  const rows = execFileSync('/bin/ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', timeout: 1000 })
  const children = new Map<number, number[]>()
  for (const line of rows.trim().split('\n')) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number)
    if (pid > 1) children.set(parent, [...children.get(parent) ?? [], pid])
  }
  const result = new Set([root])
  for (const parent of result) for (const pid of children.get(parent) ?? []) result.add(pid)
  return [...result].reverse()
}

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
  function command(script: string, args: string[] = [], input: string | Buffer = '', signal?: AbortSignal) {
    return new Promise<{ code: number; text: string }>((resolve, reject) => {
      signal?.throwIfAborted()
      const child = spawn('/usr/bin/sandbox-exec', [
        '-D', `WORK=${cwd}`, '-D', `TOOLS=${bin}`, '-D', `PAGE=${join(cwd, 'page.sock')}`, '-p', profile,
        '/bin/bash', '--noprofile', '--norc', '-c', supervise, 'supervisor', script, 'work', ...args,
      ], {
        cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        env: { PWD: cwd, HOME: cwd, TMPDIR: cwd, PATH: `/bin:/usr/bin:${bin}`, LANG: 'en_US.UTF-8' },
      })
      const output: Buffer[] = []
      child.stdout.on('data', data => output.push(data))
      child.stderr.on('data', data => output.push(data))
      child.stdin.on('error', reject).end(input)
      const control = child.stdio[3] as Duplex
      control.on('error', reject)
      let stopping = false
      const stop = () => {
        if (stopping || !child.pid) return
        stopping = true
        try {
          control.end(tree(child.pid).join('\n') + '\n')
        } catch (error) { reject(error) }
      }
      signal?.addEventListener('abort', stop, { once: true })
      const timer = setTimeout(() => {
        stop()
        reject(Error('沙盒命令超时（5 秒）'))
      }, 5000)
      child.on('error', reject)
      child.on('exit', () => { if (!stopping) control.end() })
      child.on('close', code => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', stop)
        if (signal?.aborted) return reject(signal.reason)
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
    command: (script: string, signal?: AbortSignal) => command(script, [], '', signal),
    read: (path: string) => file('cat -- "$1"', path),
    async write(path: string, data: string | Buffer) { await file('cat > "$1"', path, data) },
  }
}
