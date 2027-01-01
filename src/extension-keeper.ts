import { spawn } from 'node:child_process'
import { closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'

class IsolationError extends Error {}

function fixed(path: string) {
  if (realpathSync(path) !== path) throw new IsolationError('运行时路径不能是链接')
  return path
}

function dependencies() {
  const modules = fixed(join(import.meta.dirname, '../node_modules'))
  const names = new Set(['@earendil-works/pi-coding-agent'])
  const manifest = fixed(join(modules, '../package.json'))
  const dirs: string[] = []
  for (const name of names) {
    if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name)) throw new IsolationError('Pi 依赖名无效')
    const dir = fixed(join(modules, name))
    const pkg = JSON.parse(readFileSync(fixed(join(dir, 'package.json')), 'utf8'))
    if (name === '@earendil-works/pi-coding-agent' && (pkg.name !== name || pkg.version !== '1.11.0')) {
      throw new IsolationError('Pi 运行时版本不符')
    }
    dirs.push(dir)
    for (const dep of Object.keys(pkg.dependencies ?? {})) names.add(dep)
  }
  return { manifest, dirs }
}

function snapshot(dir: string, path: string, index: number) {
  if (!isAbsolute(path) || !/\.[cm]?[jt]s$/.test(path)) throw Error('扩展入口无效')
  const source = fixed(path.replace(/^\/(tmp|var)\//, '/private/$1/'))
  const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1) throw Error('扩展入口必须是独立普通文件')
    const target = join(dir, `${index}-${basename(path)}`)
    writeFileSync(target, readFileSync(fd), { mode: 0o400, flag: 'wx' })
    return target
  } finally { closeSync(fd) }
}

function notify(message: string | string[]) {
  if (process.connected) process.send!(message, () => {})
}

async function run(root: string) {
  const cwd = join(root, 'work')
  const home = join(root, 'home')
  const temp = join(root, 'tmp')
  const plugins = join(root, 'plugins')
  for (const dir of [cwd, home, temp, plugins]) mkdirSync(dir)
  const paths = process.argv.slice(2).map((path, i) => {
    try { return snapshot(plugins, path, i) }
    catch { throw new IsolationError(`第 ${i + 1} 个扩展入口无法安全复制，请重新扫描`) }
  })
  const node = fixed(process.execPath)
  const worker = fixed(join(import.meta.dirname, 'extension-worker.mjs'))
  const terminal = fixed(join(import.meta.dirname, 'extension-terminal.ts'))
  const { manifest, dirs: deps } = dependencies()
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
  const env = { HOME: home, TMPDIR: temp, PI_CODING_AGENT_DIR: join(home, 'agent'), PWD: cwd,
    LANG: 'en_US.UTF-8', NODE_DISABLE_COMPILE_CACHE: '1' }
  // No process-fork. The keeper owns the only sandbox child and never passes its IPC channel on.
  const ready = `import { writeSync, closeSync } from 'node:fs';
    import { isMainThread } from 'node:worker_threads';
    if (isMainThread) { writeSync(3, '1'); closeSync(3) }`
  const child = spawn('/usr/bin/sandbox-exec', [...params, '-p', profile, node,
    '--import', `data:text/javascript,${encodeURIComponent(ready)}`, worker], {
    cwd, env, stdio: [0, 1, 'ignore', 'pipe'],
  })
  const stop = () => { child.kill('SIGKILL') }
  process.once('disconnect', stop)
  if (!process.connected) stop()
  child.stdio[3]!.once('data', () => notify(paths)).on('error', stop)
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (code === 0 || !process.connected && signal === 'SIGKILL') resolve()
      else reject(new IsolationError('扩展进程异常退出'))
    })
  })
}

try {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sb-ext-')))
  try { await run(root) } finally { rmSync(root, { recursive: true, force: true }) }
} catch (error) {
  process.exitCode = 1
  const reason = error instanceof IsolationError ? error.message : '固定运行时或临时目录不可用'
  notify(`扩展隔离不可用：${reason}`)
} finally {
  if (process.connected) process.disconnect?.()
}
