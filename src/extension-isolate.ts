import { fork } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { selectEntry, type ExtensionEntry } from './extension-snapshot.ts'

type ExtensionIsolation = {
  input: Writable
  output: Readable
  paths: string[]
  close(): Promise<void>
}

export async function openExtensionIsolation(signal: AbortSignal, paths: (string | ExtensionEntry)[]): Promise<ExtensionIsolation> {
  signal.throwIfAborted()
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) {
    throw Error(`扩展隔离不可用：${process.platform} 尚未通过原生沙盒与回收验证`)
  }
  const selections = paths.map(selectEntry)
  const groups = process.platform === 'win32' ? selections.map(({ entry, dependencies }) => [entry, ...dependencies]) : undefined
  const wsl = groups && await import('./wsl-keeper.ts')
  signal.throwIfAborted()
  const keeper = wsl
    ? wsl.wslKeeper('extension-keeper.ts', groups.flat().map(file => file.source))
    : fork(new URL('./extension-keeper.ts', import.meta.url), selections.map(item => JSON.stringify(item)), {
        cwd: '/', env: {}, execArgv: [], detached: true, stdio: ['pipe', 'pipe', 'ignore', 'ipc'],
      })
  const input = keeper.stdin!
  const output = keeper.stdout!
  const ready = Promise.withResolvers<string[]>()
  const ended = Promise.withResolvers<void>()
  let failure: Error | undefined
  let phase: 'opening' | 'open' | 'closing' | 'closed' = 'opening'
  let timer = setTimeout(() => {
    failure = Error('扩展隔离不可用：启动超时')
    stop()
  }, 5000)

  function finish(code: number | null) {
    if (phase === 'closed') return
    if (code !== 0) failure ??= Error(wsl && phase === 'opening'
      ? '扩展隔离不可用：请检查 Ubuntu WSL 2 和预置的 Switchboard 运行时'
      : '扩展沙盒进程回收未能确认')
    phase = 'closed'
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    ready.reject(failure ?? Error('扩展沙盒未启动'))
    ended.resolve()
  }
  function stop() {
    input.destroy()
    output.destroy()
    if (phase === 'closing' || phase === 'closed') return
    phase = 'closing'
    clearTimeout(timer)
    if (keeper.connected) keeper.disconnect()
    timer = setTimeout(() => {
      keeper.unref()
      finish(null)
    }, 5000)
  }
  const events: NodeJS.EventEmitter = keeper
  events.on('message', (message: unknown) => {
    if (typeof message === 'string') failure = Error(message)
    else if (Array.isArray(message) && phase === 'opening') {
      clearTimeout(timer)
      phase = 'open'
      ready.resolve(message)
    }
  })
  events.on('error', (error: Error) => {
    failure = groups ? Error('扩展隔离不可用：Windows / WSL 守护通道异常', { cause: error }) : error
    if (keeper.pid) stop()
    else finish(null)
  })
  events.once('exit', finish)
  input.on('error', stop)
  output.on('error', stop)
  signal.addEventListener('abort', stop, { once: true })
  async function close() {
    stop()
    await ended.promise
    if (failure) throw failure
  }
  try {
    if (groups?.length) keeper.send(groups.map(files => files.map(file => file.version)))
    const entries = await ready.promise
    signal.throwIfAborted()
    return { input, output, paths: entries, close }
  } catch (error) {
    await close()
    signal.throwIfAborted()
    throw error
  }
}
