import { spawn } from 'node:child_process'
import { closeSync, copyFileSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { createInterface } from 'node:readline'
import type { Duplex } from 'node:stream'

const bin = join(import.meta.dirname, '../node_modules/.bin')
export const windowsWorker = join(bin, 'sb-worker.mjs')

type WindowsProgram =
  | { kind: 'pi'; distribution: string; args: string[]; files: string[] }
  | { kind: 'extension'; worker: string }

function stage(root: string, program: WindowsProgram) {
  if (program.kind === 'extension') {
    const worker = join(root, 'extension-worker.mjs')
    copyFileSync(join(import.meta.dirname, '../node_modules/@earendil-works/pi-coding-agent/package.json'), join(root, 'package.json'))
    copyFileSync(program.worker, worker)
    return [worker]
  }
  const [, cli, ...args] = program.args
  const distribution = program.distribution
  const staged = new Map<string, string>()
  for (const file of program.files) {
    if (file.startsWith(root + '\\')) continue
    const destination = join(root, relative(distribution, file))
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(file, destination)
    staged.set(file, destination)
  }
  return [staged.get(cli)!, ...args.map(arg => staged.get(arg) ?? arg)]
}

export async function runWindows(root: string, program: WindowsProgram, ready: (stop: () => void) => void) {
  const args = stage(root, program)
  const launcher = join(bin, 'sb-launch.exe')
  const node = join(bin, 'sb-node.exe')
  if ([launcher, node].some(path => realpathSync(path) !== path)) throw Error('Windows 隔离运行时不能是链接')
  if (!process.connected) return
  const cwd = join(root, 'work')
  const home = join(root, 'home')
  const temp = program.kind === 'extension' ? join(root, 'tmp') : home
  const env = { HOME: home, USERPROFILE: home, TMPDIR: temp, TEMP: temp, TMP: temp, APPDATA: home, LOCALAPPDATA: home,
    PI_CODING_AGENT_DIR: join(home, 'agent'), PWD: cwd, NODE_DISABLE_COMPILE_CACHE: '1' }
  const pi = program.kind === 'pi'
  // Node's JS realpath walks from the drive root. AppContainer can traverse
  // ancestors, but only the native API resolves the granted leaf directly.
  const bootstrap = `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    for (const name of ['realpath', 'realpathSync']) {
      const native = fs[name].native
      fs[name] = Object.assign(native, { native })
    }
    syncBuiltinESMExports()`
  const options = ['--preserve-symlinks', '--preserve-symlinks-main', '--import=data:text/javascript,' + encodeURIComponent(bootstrap)]
  if (!pi) options.push('--permission', '--allow-fs-read=' + root, '--allow-fs-write=' + cwd,
    '--allow-fs-write=' + home, '--allow-fs-write=' + temp)
  const child = spawn(launcher, [root, node, ...options, ...args], { cwd, env, windowsHide: true,
    stdio: pi ? [0, 1, 'pipe', 'pipe', 'ignore', 5] : [0, 1, 'pipe', 'pipe'] })
  if (pi) closeSync(5)
  const control = child.stdio[3] as Duplex
  let stopping = false
  let launched = false
  let status: number | undefined
  let failure: string | undefined
  function stop() {
    if (stopping) return
    stopping = true
    if (control.writable) control.end('stop\n')
  }
  child.stderr!.resume()
  control.on('error', () => { control.destroy(); stop() })
  createInterface({ input: control }).on('error', stop).on('line', line => {
    if (!launched && /^launched [1-9]\d*$/.test(line)) {
      launched = true
      if (!stopping) ready(stop)
    } else if (launched && status === undefined && /^(exit|stopped) \d+ total=[1-9]\d* active=0$/.test(line)
      && (stopping || line.startsWith('exit '))) {
      status = Number(line.split(' ')[1])
    } else {
      failure = line.startsWith('error ') ? line : '控制帧异常'
      stop()
    }
  })
  process.once('disconnect', stop)
  if (!process.connected) stop()
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  if (failure || code !== 0 || !launched || status === undefined) {
    throw Error('Windows AppContainer 启动或 Job 回收未能确认' + (failure ? '：' + failure : ''))
  }
  if (!stopping) return status
}
