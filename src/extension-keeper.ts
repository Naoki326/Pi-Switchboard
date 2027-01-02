import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { IsolationError, snapshotEntries, type ExtensionEntry } from './extension-snapshot.ts'

function fixed(path: string, kind: 'file' | 'directory' = 'file') {
  if (realpathSync(path) !== path) throw new IsolationError('运行时路径不能是链接')
  const info = statSync(path)
  if (kind === 'file' ? !info.isFile() : !info.isDirectory()) throw new IsolationError('固定运行时文件类型不符')
  return path
}

function dependencies() {
  const modules = fixed(join(dirname(import.meta.dirname), 'node_modules'), 'directory')
  const names = new Set(['@earendil-works/pi-coding-agent'])
  const manifest = fixed(join(modules, '../package.json'))
  const dirs: string[] = []
  for (const name of names) {
    if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name)) throw new IsolationError('Pi 依赖名无效')
    const dir = fixed(join(modules, name), 'directory')
    const pkg = JSON.parse(readFileSync(fixed(join(dir, 'package.json')), 'utf8'))
    if (name === '@earendil-works/pi-coding-agent' && (pkg.name !== name || pkg.version !== '1.11.0')) {
      throw new IsolationError('Pi 运行时版本不符')
    }
    dirs.push(dir)
    for (const dep of Object.keys(pkg.dependencies ?? {})) names.add(dep)
  }
  return { manifest, dirs }
}

function notify(message: string | string[]) {
  if (process.connected) process.send!(message, () => {})
}

async function run(root: string, selections: ExtensionEntry[]) {
  const cwd = join(root, 'work')
  const home = join(root, 'home')
  const temp = join(root, 'tmp')
  const plugins = join(root, 'plugins')
  for (const dir of [cwd, home, temp, plugins]) mkdirSync(dir)
  const paths = snapshotEntries(plugins, selections)
  const node = fixed(process.execPath)
  const terminal = fixed(join(import.meta.dirname, 'extension-terminal.ts'))
  const { manifest, dirs: deps } = dependencies()
  if (process.platform === 'win32') {
    const { runWindows, windowsWorker } = await import('./windows-sandbox.ts')
    const code = await runWindows(root, { kind: 'extension', worker: fixed(windowsWorker) }, () => notify(paths))
    if (code) throw new IsolationError('Windows 扩展进程异常退出')
    return
  }
  const worker = fixed(join(import.meta.dirname, 'extension-worker.mjs'))
  const env = { HOME: home, TMPDIR: temp, PI_CODING_AGENT_DIR: join(home, 'agent'), PWD: cwd,
    LANG: 'en_US.UTF-8', NODE_DISABLE_COMPILE_CACHE: '1' }
  const ready = `import { writeSync, closeSync } from 'node:fs';
    import { isMainThread } from 'node:worker_threads';
    if (isMainThread) { writeSync(3, '1'); closeSync(3) }`
  const preload = `data:text/javascript,${encodeURIComponent(ready)}`
  if (process.platform === 'linux') {
    const { runLinuxExtension } = await import('./extension-linux.ts')
    return runLinuxExtension({ node, worker, terminal, manifest, deps, plugins, cwd, home, temp, env, ready: preload }, () => notify(paths))
  }
  const ancestors = new Set<string>()
  for (const file of [node, worker, cwd, ...deps]) {
    for (let dir = dirname(file); dir !== '/'; dir = dirname(dir)) ancestors.add(dir)
  }
  const params: string[] = []
  function param(path: string) {
    const name = `EXT${params.length}`
    params.push('-D', `${name}=${path}`)
    return `(param "${name}")`
  }
  const profile = `
    (version 1)
    (deny default)
    (import "dyld-support.sb")
    (allow sysctl-read (sysctl-name-prefix "hw.pagesize") (sysctl-name "hw.machine")
      (sysctl-name "kern.ostype") (sysctl-name "kern.osrelease") (sysctl-name "kern.version")
      (sysctl-name "kern.hostname") (sysctl-name "kern.osversion"))
    (allow process-exec file-read* file-map-executable (literal ${param(node)}))
    (allow file-read* file-map-executable (subpath "/usr/lib") (subpath "/System/Library"))
    (allow file-read-metadata ${[...ancestors].map(path => `(literal ${param(path)})`).join(' ')})
    (allow file-read* (literal ${param(manifest)}) (literal ${param(worker)}) (literal ${param(terminal)}) (subpath ${param(plugins)})
      ${deps.map(path => `(subpath ${param(path)})`).join(' ')})
    (allow file-read* file-write* (literal "/dev/null")
      (subpath ${param(home)}) (subpath ${param(temp)}) (subpath ${param(cwd)}))`
  // No process-fork. The keeper owns the only sandbox child and never passes its IPC channel on.
  const child = spawn('/usr/bin/sandbox-exec', [...params, '-p', profile, node, '--import', preload, worker], {
    cwd, env, stdio: [0, 1, 'ignore', 'pipe'],
  })
  await new Promise<void>((resolve, reject) => {
    // A failed kill is not proof of exit. Only close releases the private directory.
    let failure: Error | undefined
    child.on('error', error => { failure = error })
    child.once('close', (code, signal) => {
      if (failure) reject(failure)
      else if (code === 0 || !process.connected && signal === 'SIGKILL') resolve()
      else reject(new IsolationError('扩展进程异常退出'))
    })
    const stop = () => { child.kill('SIGKILL') }
    process.once('disconnect', stop)
    if (!process.connected) stop()
    child.stdio[3]?.once('data', () => notify(paths)).on('error', stop)
  })
}

process.once('message', async (selections: ExtensionEntry[]) => {
  if (!process.connected) return
  try {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sb-ext-')))
    try { await run(root, selections) } finally { rmSync(root, { recursive: true, force: true, maxRetries: process.platform === 'win32' ? 3 : 0 }) }
  } catch (error) {
    process.exitCode = 1
    const reason = error instanceof IsolationError ? error.message : '固定运行时或临时目录不可用'
    notify(`扩展隔离不可用：${reason}`)
  } finally {
    if (process.connected) process.disconnect?.()
  }
})
