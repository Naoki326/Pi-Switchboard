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
  if (process.platform !== 'darwin') throw Error(`扩展隔离不可用：${process.platform} 尚未通过原生沙盒与回收验证`)
  const keeper = fork(new URL('./extension-keeper.ts', import.meta.url), paths.map(selectEntry), {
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
    phase = 'closed'
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    if (code !== 0) failure ??= Error('扩展沙盒进程回收未能确认')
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
  keeper.on('message', message => {
    if (typeof message === 'string') failure = Error(message)
    else if (Array.isArray(message) && phase === 'opening') {
      clearTimeout(timer)
      phase = 'open'
      ready.resolve(message)
    }
  })
  keeper.on('error', error => {
    failure = error
    if (keeper.pid) stop()
    else finish(null)
  })
  keeper.once('exit', finish)
  input.on('error', stop)
  output.on('error', stop)
  signal.addEventListener('abort', stop, { once: true })
  async function close() {
    stop()
    await ended.promise
    if (failure) throw failure
  }
  try {
    const entries = await ready.promise
    signal.throwIfAborted()
    return { input, output, paths: entries, close }
  } catch (error) {
    await close()
    signal.throwIfAborted()
    throw error
  }
}
