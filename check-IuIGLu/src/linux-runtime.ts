import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)

// Only platform plumbing lives here. Project commands still go through bwrap,
// never through a host login shell or a host browser.
export async function linuxRuntime(store: string) {
  if (process.platform === 'linux') {
    return {
      history: store,
      start: ([command, ...args]: string[]) => spawn(command, args, { cwd: '/' }),
      run: (command: string, ...args: string[]) => exec(command, args, { cwd: '/' }),
      close() {},
    }
  }
  if (process.platform !== 'win32') throw Error('项目副本需要 Linux 隔离环境；当前平台尚未接入，未在宿主执行命令。')
  const prefix = ['-d', 'Ubuntu', '--cd', '/', '--exec']
  const run = (...args: string[]) => exec('wsl.exe', [...prefix, ...args])
  const history = (await run('/usr/bin/wslpath', '-a', store.replaceAll('\\', '/'))).stdout.trim()
  const start = (args: string[]) => spawn('wsl.exe', [...prefix, ...args])
  // WSL can shut down and discard /tmp between two tool calls while the model thinks.
  // Keep just this workspace's distro alive until cleanup, including on cancellation.
  const hold = start(['/usr/bin/cat'])
  hold.stdin.on('error', () => {})
  await new Promise<void>((resolve, reject) => {
    hold.once('error', reject)
    hold.once('spawn', resolve)
  })
  return { history, start, run, close: () => hold.stdin.end() }
}
