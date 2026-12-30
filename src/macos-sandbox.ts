import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { Duplex } from 'node:stream'
import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { nodeProbe, offlineNode } from './macos-node.ts'
import { commandIdentity } from './macos-sandbox-members.ts'

const profile = `
(version 1)
(deny default)
(import "dyld-support.sb")
(allow process-fork)
(allow signal (target same-sandbox))
(allow mach-lookup (global-name (param "POSITIVE")))
(deny mach-lookup (global-name (param "NEGATIVE")))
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

// Keep the reaper alive through the last scan, even after the script exits.
// The script never inherits the control socket. Seatbelt checks same-sandbox
// again at signal delivery, including if a PID was reused between checks.
const supervise = `
echo ready >&3
read -r start <&3 && [[ $start == start ]] || exit 93
exec 4<&0
(
  /bin/bash --noprofile --norc -c "$@" 3<&- 4<&-
  echo "$?" >&3
) <&4 &
exec 4<&-
while read -r pid <&3; do
  if [[ $pid =~ ^[1-9][0-9]*$ && $pid -gt 1 && $pid != $$ ]]; then
    kill -KILL "$pid" 2>/dev/null
  fi
done
exit 0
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
  // Probe with just Node; only locked projects get npm and that lock's dependencies.
  const nodeRuntime = (await lstat(bin).catch(initFailure)).isFile()
  const path = nodeRuntime ? dirname(bin) : bin
  let config: { params: string[]; profile: string; env: NodeJS.ProcessEnv } = {
    params: [], profile: '', env: {
      HOME: cwd, TMPDIR: cwd, PATH: `/bin:/usr/bin:${path}`,
      // A bare Node runtime cannot stat host ancestors for realpath.
      NODE_OPTIONS: '--preserve-symlinks-main --preserve-symlinks',
    },
  }
  type Options = {
    args?: string[]; input?: string | Buffer; signal?: AbortSignal
    timeout?: number; stream?: (data: Buffer) => void; binary?: Buffer[]
  }
  function command(script: string, { args = [], input = '', signal, timeout, stream, binary }: Options = {}) {
    return new Promise<{ code: number; text: string }>((resolve, reject) => {
      signal?.throwIfAborted()
      const identity = commandIdentity()
      const child = spawn('/usr/bin/sandbox-exec', [
        ...identity.params, ...config.params,
        '-D', `WORK=${cwd}`, '-D', `TOOLS=${bin}`, '-D', `PAGE=${join(cwd, 'page.sock')}`, '-p', profile + config.profile,
        '/bin/bash', '--noprofile', '--norc', '-c', supervise, 'supervisor', script, 'work', ...args,
      ], {
        cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        env: { PWD: cwd, LANG: 'en_US.UTF-8', ...config.env },
      })
      const output: Buffer[] = []
      const emit = (data: Buffer) => { if (stream) stream(data); else output.push(data) }
      child.stdout.on('data', binary ? data => binary.push(data) : emit)
      child.stderr.on('data', emit)
      child.stdin.on('error', reject).end(input)
      const control = child.stdio[3] as Duplex
      control.on('error', reject)
      let started = false
      let stopping = false
      let status: number | undefined
      let failure: unknown
      const stop = () => {
        if (stopping || !child.pid) return
        stopping = true
        try {
          if (!started) return
          // Rescan after delivery: a fork concurrent with one sample may be
          // visible only in the next. Never fall back to ancestry or group kill.
          let empty = false
          let failures = 0
          for (let pass = 0; pass < 8; pass++) {
            let members: number[]
            try { members = identity.members(child.pid) }
            catch (cause) {
              // A failed scan proves neither membership nor absence. Keep the
              // same-sandbox reaper alive; never reuse PIDs from an old scan.
              empty = false
              if (++failures < 3) continue
              throw Error('沙盒进程回收未能确认：身份扫描失败', { cause })
            }
            if (empty && !members.length) return
            empty = members.length === 0
            if (!empty) control.write(members.join('\n') + '\n')
          }
          throw Error('沙盒进程回收未能确认')
        } catch (error) {
          failure = error
          // A survivor may hold the output pipes indefinitely. Report the
          // failed cleanup rather than waiting for EOF or claiming success.
          child.stdout.destroy()
          child.stderr.destroy()
        } finally { control.end() }
      }
      createInterface({ input: control }).on('error', reject).on('line', line => {
        if (stopping || !child.pid) return
        if (!started && line === 'ready') {
          try {
            if (identity.members(child.pid).length) throw Error('沙盒身份不唯一')
            started = true
            control.write('start\n')
            return
          } catch (error) { failure = error }
        } else if (started && /^\d+$/.test(line)) status = Number(line)
        else failure = Error('沙盒控制通道异常')
        stop()
      })
      signal?.addEventListener('abort', stop, { once: true })
      const timer = setTimeout(() => {
        failure ??= Error(timeout ? `timeout:${timeout}` : '沙盒命令超时（5 秒）')
        stop()
      }, (timeout || 5) * 1000)
      child.on('error', reject)
      child.on('close', code => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', stop)
        if (failure) return reject(failure)
        const text = Buffer.concat(output).toString()
        if (started && code !== 0) return reject(Error(text || '沙盒控制进程异常退出'))
        if (signal?.aborted) return reject(signal.reason)
        if (status === undefined) return reject(Error(text || '沙盒命令未返回退出码'))
        resolve({ code: status, text })
      })
    })
  }
  // Check profile loading and shell startup before accepting a project command.
  const probe = await command(nodeRuntime ? nodeProbe : 'printf ready').catch(initFailure)
  if (probe.code !== 0 || !/^ready([a-f0-9]{64})?$/.test(probe.text)) initFailure(probe.text || `沙盒退出 ${probe.code}`)
  if (probe.text !== 'ready') config = await offlineNode(cwd, bin, probe.text.slice(5)).catch(initFailure)

  const browsers = process.env.SWITCHBOARD_MAC_BROWSERS
  if (nodeRuntime && browsers) {
    const root = await realpath(browsers).catch(initFailure)
    const bundle = join(root, 'chromium_headless_shell-1260/chrome-headless-shell-mac-arm64')
    const chrome = join(bundle, 'chrome-headless-shell')
    if (await realpath(chrome).catch(initFailure) !== chrome) initFailure('浏览器包不能是链接')
    config.env.CHROME = chrome
    config.params.push('-D', `BROWSER=${bundle}`)
    config.profile += `
      (allow process-exec file-read* file-map-executable (subpath (param "BROWSER")))
      (allow sysctl-read (sysctl-name "kern.osproductversion") (sysctl-name "hw.ncpu")
        (sysctl-name "hw.memsize") (sysctl-name "hw.logicalcpu") (sysctl-name "hw.physicalcpu"))`
  }

  async function file(script: string, path: string, input?: string | Buffer, pattern?: string) {
    const stdout: Buffer[] = []
    const args = pattern === undefined ? [path] : [path, pattern]
    const { code, text } = await command(script, { args, input, binary: stdout })
    if (code) throw Error(text || `沙盒文件操作失败：${code}`)
    return Buffer.concat(stdout)
  }
  const readFile = (path: string) => file('cat -- "$1"', path)
  return {
    // Builds need longer than the five-second startup and file probes.
    command: (script: string, signal?: AbortSignal, timeout = 120, stream?: (data: Buffer) => void) =>
      command(script, { signal, timeout, stream }),
    readFile,
    read: async (path: string) => (await readFile(path)).toString(),
    async write(path: string, data: string | Buffer) { await file('cat > "$1"', path, data) },
    async access(path: string) { await file('test -f "$1"', path) },
    async mkdirParent(path: string) { await file('mkdir -p "$1"', path) },
    async list(path: string) { return (await file('ls -Ap "$1"', path)).toString() },
    async grep(path: string, pattern: string) {
      const output = await file('grep -rnIF -e "$2" "$1"; status=$?; if [ "$status" = 1 ]; then echo "未找到"; else exit "$status"; fi', path, '', pattern)
      return output.toString().replaceAll(/^\.\//gm, '')
    },
  }
}
