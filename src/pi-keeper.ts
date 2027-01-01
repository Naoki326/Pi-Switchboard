import { spawn } from 'node:child_process'
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync,
  realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Duplex } from 'node:stream'
import { commandIdentity } from './macos-sandbox-members.ts'
import { piArgs } from './pi-launch.ts'
import type { PiPreparation, PiReady } from './pi-isolate.ts'
import type { MethodSnapshot } from './pi-method-box.ts'

// The reaper must remain in the sandbox through the final two identity scans.
// Only Pi keeps the bridge. Only the reaper and its waiter keep the control pipe.
const supervise = `
echo ready >&3
read -r start <&3 || exit 0
[[ $start == start ]] || exit 93
exec 4<&0
(
  "$@" <&4 3<&- 4<&- &
  main=$!
  exec 4<&- 5<&- 0<&- 1>&- 2>&-
  echo launched >&3
  wait "$main"
  echo "$?" >&3
) &
exec 4<&- 5<&- 0<&- 1>&- 2>&-
while read -r pid <&3; do
  if [[ $pid =~ ^[1-9][0-9]*$ && $pid -gt 1 && $pid != $$ ]]; then
    kill -KILL "$pid" 2>/dev/null
  fi
done
exit 0
`

// Pi checks the saved cwd at startup. Neither that path nor parentSession belongs in this box.
function localSession(session: string, cwd: string) {
  try {
    const lines = session.trimEnd().split('\n')
    const { type, version, id, timestamp } = JSON.parse(lines[0])
    if (type !== 'session' || version !== 3 || typeof id !== 'string' || !id) throw Error()
    lines[0] = JSON.stringify({ type, version, id, timestamp, cwd })
    const seen = new Set<string>()
    let leaf: string | null = null
    for (let i = 1; i < lines.length; i++) {
      const entry = JSON.parse(lines[i])
      if (!entry.type || entry.type === 'session' || entry.parentId !== leaf ||
          typeof entry.id !== 'string' || !entry.id || seen.has(entry.id)) throw Error()
      seen.add(entry.id)
      leaf = entry.id
    }
    return lines.join('\n') + '\n'
  } catch { throw Error('本次 Pi 会话不是有效的单枝 JSONL') }
}

function installMethod(root: string, snapshot: MethodSnapshot, locked: string[]) {
  function local(path: string) {
    if (path.split('/').some(part => !part || part === '.' || part === '..')) throw Error('Pi 方法包路径无效')
    return join(root, path)
  }
  mkdirSync(root)
  const directories = snapshot.directories.map(local)
  for (const dir of directories) mkdirSync(dir, { recursive: true })
  const entry = local(snapshot.entry)
  for (const { path, bytes, mode } of snapshot.files) {
    const file = local(path)
    writeFileSync(file, bytes, { flag: 'wx', mode: 0o400 })
    chmodSync(file, 0o444 | (mode & 0o111))
  }
  if (!statSync(entry).isFile()) throw Error('Pi 方法包入口无效')
  for (const dir of [root, ...directories]) {
    chmodSync(dir, 0o555)
    locked.push(dir)
  }
  if (snapshot.workerError) return { root, entry, workerError: snapshot.workerError }
  return { root, entry, worker: snapshot.worker && local(snapshot.worker) }
}

type Box = { root: string; canRemove: boolean; locked: string[]; blank?: { fd: number; file: string; header: Buffer } }

function verifyBlank(box: Box) {
  if (!box.blank) throw Error('Pi 备用箱没有空会话')
  const { fd, file, header } = box.blank
  const original = fstatSync(fd, { bigint: true })
  const current = lstatSync(file, { bigint: true })
  const actual = Buffer.alloc(header.length)
  if (original.dev !== current.dev || original.ino !== current.ino || current.nlink !== 1n || current.size !== BigInt(header.length) ||
      readSync(fd, actual) !== header.length || !actual.equals(header)) throw Error('Pi 备用会话头已变更')
  closeSync(fd)
  delete box.blank
}

function prepareExecution(box: Box, options: PiPreparation) {
  const { root, locked } = box
  // The host supplies size-checked images. Pi's resize worker cannot load Photon in this sandbox.
  const agentDir = join(root, 'home/agent')
  mkdirSync(agentDir)
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ images: { autoResize: false } }), { flag: 'wx', mode: 0o600 })
  const sessionFile = join(root, 'home/session.jsonl')
  if (options.session !== undefined) {
    const session = localSession(options.session, join(root, 'work'))
    writeFileSync(sessionFile, session, { flag: 'wx', mode: 0o600 })
    if (options.blankUntil !== undefined) {
      if (session.trimEnd().includes('\n')) throw Error('Pi 备用箱不能包含历史记录')
      box.blank = { fd: openSync(sessionFile, 'r'), file: sessionFile, header: Buffer.from(session) }
    }
  }
  const method = options.methodPackage && installMethod(join(root, 'method'), options.methodPackage, locked)
  let skillFile = method?.entry
  if (options.skill !== undefined) {
    const { name, content } = options.skill
    if (typeof name !== 'string' || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
      throw Error('本次 Pi 方法名称无效')
    }
    const dir = join(root, 'skills', name)
    mkdirSync(dir, { recursive: true })
    skillFile = join(dir, 'SKILL.md')
    writeFileSync(skillFile, content, { flag: 'wx', mode: 0o400 })
  }
  return { kind: options.kind, sessionFile, skillFile, method }
}

function runtime(box: Box, options: 'trial' | PiPreparation) {
  const { root } = box
  function fixed(path: string) {
    if (realpathSync(path) !== path) throw Error('Pi 运行时路径不能是链接')
    return path
  }
  const node = fixed(process.execPath)
  const modules = join(import.meta.dirname, '../node_modules')
  const agent = join(modules, '@earendil-works/pi-coding-agent')
  const bundle = join(agent, 'dist/bundle')
  const chunks = fixed(join(bundle, 'chunks'))
  const cli = join(bundle, 'cli.js')
  const bridge = join(import.meta.dirname, 'pi-bridge.mjs')
  const manifest = join(agent, 'package.json')
  const jiti = join(modules, 'jiti')
  const loader = join(jiti, 'package.json')
  const files = [bridge, manifest, cli, join(bundle, 'cli-runtime.js'), loader,
    join(jiti, 'lib/jiti.cjs'), join(jiti, 'dist/jiti.cjs'), join(jiti, 'dist/babel.cjs'),
    ...readdirSync(chunks).filter(file => file.endsWith('.js')).map(file => join(chunks, file))]
  for (const path of files) {
    if (!statSync(fixed(path)).isFile()) throw Error('Pi 运行时需要普通文件')
  }
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
  const dep = JSON.parse(readFileSync(loader, 'utf8'))
  if (pkg.name !== '@earendil-works/pi-coding-agent' || pkg.version !== '1.11.0'
    || dep.name !== 'jiti' || dep.version !== pkg.dependencies.jiti) throw Error('Pi 运行时版本不符')
  if (options !== 'trial' && options.codemode === true) {
    if (!files.includes(join(chunks, 'codemode-worker.js'))) throw Error('Codemode 缺少 Pi 自带的 QuickJS worker')
    const quickjs = join(modules, 'quickjs-wasi')
    try {
      const metadata = fixed(join(quickjs, 'package.json'))
      const wasm = fixed(join(quickjs, 'quickjs.wasm'))
      if (!statSync(metadata).isFile() || !statSync(wasm).isFile()) throw Error()
      const vm = JSON.parse(readFileSync(metadata, 'utf8'))
      if (vm.name !== 'quickjs-wasi' || vm.version !== pkg.dependencies['quickjs-wasi']) throw Error()
      files.push(metadata, wasm)
    } catch { throw Error('Codemode 缺少与 Pi 匹配的 QuickJS 运行时') }
  }
  const cwd = join(root, 'work')
  const home = join(root, 'home')
  mkdirSync(cwd)
  mkdirSync(home)
  const execution = options === 'trial' ? undefined : prepareExecution(box, options)
  const method = execution?.method
  if (execution?.skillFile && !method) files.push(execution.skillFile)
  const ancestors = new Set<string>()
  for (const file of [node, ...files, cwd]) {
    for (let dir = dirname(file); dir !== '/'; dir = dirname(dir)) ancestors.add(dir)
  }
  const params: string[] = []
  function param(path: string) {
    const name = `PI${params.length}`
    params.push('-D', `${name}=${path}`)
    return `(param "${name}")`
  }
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
    (allow process-exec file-read* file-map-executable (literal ${param(node)}) (literal "/bin/bash"))
    (allow file-read* file-map-executable (subpath "/usr/lib") (subpath "/System/Library"))
    (allow file-read-metadata ${[...ancestors].map(path => `(literal ${param(path)})`).join(' ')})
    (allow file-read* ${files.map(path => `(literal ${param(path)})`).join(' ')})
    ${method ? `(allow file-read* (subpath ${param(method.root)}))` : ''}
    (allow file-read* file-write* (literal "/dev/null") (subpath ${param(home)}) (subpath ${param(cwd)}))`
  const env = { HOME: home, TMPDIR: home, PI_CODING_AGENT_DIR: join(home, 'agent'), PATH: '/bin',
    PWD: cwd, LANG: 'en_US.UTF-8', NODE_DISABLE_COMPILE_CACHE: '1' }
  return { cwd, env, method, args: [...params, '-p', profile, '/bin/bash', '--noprofile', '--norc', '-c', supervise,
    'supervisor', node, cli, ...piArgs(bridge, execution)] }
}

function notify(message: string | number | PiReady) {
  if (process.connected) process.send!(message, () => {})
}

function run(box: Box, options: 'trial' | PiPreparation) {
  const { cwd, env, args, method } = runtime(box, options)
  const blankUntil = options === 'trial' ? undefined : options.blankUntil
  const identity = commandIdentity()
  const child = spawn('/usr/bin/sandbox-exec', [...identity.params, ...args], {
    cwd, env, stdio: [0, 1, 2, 'pipe', 'ignore', 5],
  })
  closeSync(5)
  const control = child.stdio[3] as Duplex
  return new Promise<void>((resolve, reject) => {
    let phase: 'starting' | 'launching' | 'running' | 'stopping' = 'starting'
    let failure: unknown
    let timer = setTimeout(() => stop(Error('Pi 沙盒启动超时')), 3000)
    function stop(error?: unknown) {
      if (phase === 'stopping') return
      failure = error
      clearTimeout(timer)
      phase = 'stopping'
      // A stopped reaper or a surviving waiter can keep the control pipe open.
      const deadline = performance.now() + 2500
      timer = setTimeout(() => {
        control.destroy()
        child.kill('SIGKILL')
        child.unref()
        reject(Error('Pi 沙盒进程回收未能确认：守护超时'))
      }, 2500)
      try {
        if (box.canRemove || !child.pid) return
        let empty = false
        for (let pass = 0; pass < 8 && performance.now() < deadline; pass++) {
          const members = identity.members(child.pid)
          if (empty && !members.length) return
          empty = !members.length
          if (!empty) control.write(members.join('\n') + '\n')
        }
        failure = Error('Pi 沙盒进程回收未能确认')
      } catch (cause) { failure = Error('Pi 沙盒进程回收未能确认：身份扫描失败', { cause }) }
      finally { control.end() }
    }
    child.once('error', stop)
    control.on('error', stop)
    createInterface({ input: control }).on('error', stop).on('line', line => {
      if (phase === 'stopping' || !child.pid) return
      if (phase === 'starting' && line === 'ready') {
        try {
          if (identity.members(child.pid).length) throw Error('Pi 沙盒身份不唯一')
          phase = 'launching'
          box.canRemove = false
          control.write('start\n')
        } catch (error) { stop(error) }
      } else if (phase === 'launching' && line === 'launched') {
        clearTimeout(timer)
        phase = 'running'
        // Pi can block the host event loop in a synchronous credential command.
        if (blankUntil !== undefined) {
          const remaining = Number(blankUntil - process.hrtime.bigint()) / 1e6
          if (remaining <= 0) return stop()
          timer = setTimeout(() => stop(), Math.ceil(remaining))
          process.once('message', message => {
            if (phase !== 'running' || message !== 'bind' || process.hrtime.bigint() >= blankUntil) return stop()
            try { verifyBlank(box) } catch { return stop() }
            clearTimeout(timer)
            notify({ type: 'bound' })
          })
        }
        if (process.connected) notify({ type: 'ready', method })
        else stop()
      } else if (phase === 'running' && /^\d+$/.test(line)) {
        notify(Number(line))
        stop()
      } else stop(Error('Pi 沙盒控制通道异常'))
    })
    child.once('exit', () => {
      if (phase !== 'stopping') stop(Error('Pi 沙盒守护异常退出'))
    })
    child.once('close', code => {
      clearTimeout(timer)
      if (failure || phase !== 'stopping' || code !== 0) return reject(failure ?? Error('Pi 沙盒守护异常退出'))
      box.canRemove = true
      resolve()
    })
    // Wait for the fork before scanning. Two empty scans before it prove nothing.
    process.once('disconnect', () => { if (phase !== 'launching') stop() })
    if (!process.connected) stop()
  })
}

process.once('message', async (options: 'trial' | PiPreparation) => {
  if (!process.connected) return
  try {
    if (options !== 'trial' && options.kind !== 'execution') throw Error('未知 Pi 启动模式')
    const box: Box = { root: realpathSync(mkdtempSync(join(tmpdir(), 'sb-pi-'))), canRemove: true, locked: [] }
    try { await run(box, options) } finally {
      if (box.blank) closeSync(box.blank.fd)
      if (box.canRemove) {
        for (const dir of box.locked) chmodSync(dir, 0o700)
        rmSync(box.root, { recursive: true, force: true })
      }
    }
  } catch (error) {
    process.exitCode = 1
    notify(`Pi 隔离不可用：${error instanceof Error ? error.message : error}`)
  } finally {
    if (process.connected) process.disconnect?.()
  }
})
