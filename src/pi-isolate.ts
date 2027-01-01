import { fork } from 'node:child_process'
import type { Duplex, Readable, Writable } from 'node:stream'

export type PiIsolation = {
  input: Writable
  output: Readable
  bridge: Duplex
  exited: Promise<number | null>
  close(): Promise<void>
}

export async function openPiIsolation(signal: AbortSignal): Promise<PiIsolation> {
  signal.throwIfAborted()
  if (process.platform !== 'darwin') {
    throw Error(`Pi 隔离不可用：${process.platform} 尚未通过原生沙盒与回收验证`)
  }
  const keeper = fork(new URL('./pi-keeper.ts', import.meta.url), [], {
    cwd: '/', env: {}, execArgv: [], detached: true,
    stdio: ['pipe', 'pipe', 'pipe', 'ipc', 'ignore', 'pipe'],
  })
  const input = keeper.stdin!
  const output = keeper.stdout!
  const bridge = keeper.stdio.at(5) as Duplex
  const ready = Promise.withResolvers<void>()
  let status: number | null = null
  let failure: Error | undefined
  const exited = new Promise<number | null>(resolve => {
    keeper.on('message', message => {
      if (message === 'ready') ready.resolve()
      else if (typeof message === 'number') status = message
      else if (typeof message === 'string') failure = Error(message)
    })
    keeper.on('error', error => {
      failure = error
      if (!keeper.pid) {
        ready.reject(error)
        resolve(null)
      }
    })
    keeper.once('exit', code => {
      signal.removeEventListener('abort', stop)
      if (code !== 0) failure ??= Error('Pi 沙盒进程回收未能确认')
      ready.reject(failure ?? Error('Pi 沙盒未启动'))
      resolve(failure ? null : status)
    })
  })
  // A close can race a write on either pipe. Neither pipe outlives the dispatch.
  function stop() {
    bridge.destroy()
    input.destroy()
    if (keeper.connected) keeper.disconnect()
  }
  for (const pipe of [input, output, bridge]) pipe.on('error', stop)
  keeper.stderr!.resume()
  signal.addEventListener('abort', stop, { once: true })
  async function close() {
    stop()
    await exited
    if (failure) throw failure
  }
  try {
    await ready.promise
    signal.throwIfAborted()
    return { input, output, bridge, exited, close }
  } catch (error) {
    await close()
    signal.throwIfAborted()
    throw error
  }
}
