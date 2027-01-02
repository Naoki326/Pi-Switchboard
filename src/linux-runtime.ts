import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)

// Only platform plumbing lives here. Project commands still go through bwrap,
// never through a host login shell or a host browser.
export async function linuxRuntime(store: string) {
  if (process.platform !== 'linux') throw Error('此工作区需要原生 Linux 隔离环境')
  return {
    history: store,
    start: ([command, ...args]: string[]) => spawn(command, args, { cwd: '/' }),
    run: (command: string, ...args: string[]) => exec(command, args, { cwd: '/' }),
  }
}
