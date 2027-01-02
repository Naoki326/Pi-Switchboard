import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { dirname, relative } from 'node:path'
import type { Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { IsolationError } from './extension-snapshot.ts'

// A private network namespace still has loopback and does not cover every socket family.
// Deny socket creation (including via io_uring), not local socketpair used for child stdio.
function offlineFilter() {
  const abi = process.arch === 'x64' ? { arch: 0xc000003e, socket: 41 }
    : process.arch === 'arm64' ? { arch: 0xc00000b7, socket: 198 } : undefined
  if (!abi) throw new IsolationError(`Linux 扩展网络隔离不支持 ${process.arch}`)
  // Linux sock_filter: opcode, true/false jump offsets, immediate (seccomp_data nr=0, arch=4).
  const instructions = [
    [0x20, 0, 0, 4], [0x15, 1, 0, abi.arch], [0x06, 0, 0, 0x00050001], // other ABI: EPERM
    [0x20, 0, 0, 0], [0x54, 0, 0, 0xbfffffff], // mask __X32_SYSCALL_BIT
    [0x15, 1, 0, abi.socket], [0x15, 0, 1, 425], // socket, io_uring_setup
    [0x06, 0, 0, 0x00050001], [0x06, 0, 0, 0x7fff0000], // EPERM / ALLOW
  ]
  const bytes = Buffer.alloc(instructions.length * 8)
  instructions.forEach(([op, yes, no, value], i) => {
    bytes.writeUInt16LE(op, i * 8)
    bytes[i * 8 + 2] = yes
    bytes[i * 8 + 3] = no
    bytes.writeUInt32LE(value, i * 8 + 4)
  })
  return bytes
}

// Never signal a numeric PID. After bwrap dies its PID 1 must finish kernel teardown
// of the entire namespace (including detached children) before we acknowledge close.
async function waitForExit(pid: number) {
  const deadline = performance.now() + 3000
  while (performance.now() < deadline) {
    // A zombie is no longer executing, but its PID has not yet been reaped.
    if (!statSync(`/proc/${pid}`, { throwIfNoEntry: false })) return
    await delay(10)
  }
  throw new IsolationError('Linux 扩展 PID 命名空间回收未能确认')
}

export async function runLinuxExtension(box: {
  node: string; worker: string; terminal: string; manifest: string; deps: string[]; plugins: string
  cwd: string; home: string; temp: string; env: Record<string, string>; ready: string
}, onReady: () => void) {
  const { node, worker, terminal, manifest, deps, plugins, cwd, home, temp, env, ready } = box
  const filter = offlineFilter()
  // Make the worker itself PID 1. The default bwrap reaper can outlive the worker
  // while an extension's detached process keeps running. No /proc or model bridge.
  const child = spawn('/usr/bin/bwrap', [
    '--unshare-user', '--unshare-all', '--disable-userns', '--die-with-parent', '--new-session', '--as-pid-1',
    '--uid', '65534', '--gid', '65534', '--cap-drop', 'ALL', '--info-fd', '4', '--seccomp', '5',
    '--dev', '/dev', '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
    '--ro-bind', node, '/node', '--ro-bind', worker, '/src/extension-worker.mjs',
    '--ro-bind', terminal, '/src/extension-terminal.ts', '--ro-bind', manifest, '/package.json',
    ...deps.flatMap(dir => ['--ro-bind', dir, '/' + relative(dirname(manifest), dir)]),
    '--ro-bind', plugins, plugins, '--bind', cwd, cwd, '--tmpfs', home, '--tmpfs', temp,
    '--remount-ro', '/', '--chdir', cwd, '--', '/node', '--import', ready, '/src/extension-worker.mjs',
  ], { cwd: '/', env, stdio: [0, 1, 'ignore', 'pipe', 'pipe', 'pipe'] })
  const stop = () => { child.kill('SIGKILL') }
  process.once('disconnect', stop)
  if (!process.connected) stop()
  let init: number | undefined
  let started = false
  let info = ''
  const status = child.stdio[4]!
  status.on('error', stop).on('data', chunk => { info += chunk }).once('end', () => {
    if (!info) return
    let pid: number
    try { pid = JSON.parse(info)['child-pid'] } catch { return stop() }
    if (!Number.isSafeInteger(pid) || pid <= 1) return stop()
    init = pid
    if (started) onReady()
  })
  child.stdio[3]!.on('error', stop).once('data', () => {
    started = true
    if (init) onReady()
  })
  const rules = child.stdio.at(5) as Writable
  rules.on('error', stop).end(filter)
  const code = await new Promise<number | null>(resolve => {
    child.once('error', stop)
    child.once('close', resolve)
  })
  if (init) await waitForExit(init)
  if (!process.connected) return
  if (!started || !init) throw new IsolationError('Linux 扩展沙盒 bwrap 或网络隔离启动失败')
  if (code !== 0) throw new IsolationError('Linux 扩展进程异常退出')
}
