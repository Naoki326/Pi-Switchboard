import { fork } from 'node:child_process'
import type { Duplex, Readable, Writable } from 'node:stream'

export type PiIsolation = {
  input: Writable
  output: Readable
  bridge: Duplex
  exited: Promise<number | null>
  close(): Promise<void>
}

export type PiExecutionBox = {
  kind: 'execution'
  session?: string
  codemode?: boolean
  skill?: { name: string; content: string }
}

function preparation(options?: PiExecutionBox): 'trial' | PiExecutionBox {
  if (options === undefined) return 'trial'
  const { kind, session, skill } = options
  if (kind !== 'execution' || (session !== undefined && typeof session !== 'string')) throw Error('Pi 执行参数无效')
  const codemode = options.codemode === true
  if (skill === undefined) return { kind, session, codemode }
  const { name, content } = skill
  if (typeof name !== 'string' || typeof content !== 'string') throw Error('Pi 方法参数无效')
  return { kind, session, codemode, skill: { name, content } }
}

export async function openPiIsolation(signal: AbortSignal, options?: PiExecutionBox): Promise<PiIsolation> {
  signal.throwIfAborted()
  if (process.platform !== 'darwin') {
    throw Error(`Pi 隔离不可用：${process.platform} 尚未通过原生沙盒与回收验证`)
  }
  const request = preparation(options)
  const keeper = fork(new URL('./pi-keeper.ts', import.meta.url), [], {
    cwd: '/', env: {}, execArgv: [], detached: true,
    stdio: ['pipe', 'pipe', 'pipe', 'ipc', 'ignore', 'pipe'],
  })
  const input = keeper.stdin!
  const output = keeper.stdout!
  const bridge = keeper.stdio.at(5) as Duplex
  const ready = Promise.withResolvers<void>()
  const ended = Promise.withResolvers<number | null>()
  let phase: 'opening' | 'open' | 'closing' | 'closed' = 'opening'
  let status: number | null = null
  let failure: Error | undefined
  let timer = setTimeout(() => {
    failure = Error('Pi 隔离不可用：守护启动超时')
    stop()
  }, 5000)

  function finish(code: number | null) {
    if (phase === 'closed') return
    phase = 'closed'
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    if (code !== 0) failure ??= Error('Pi 沙盒进程回收未能确认')
    if (failure) {
      // An unverified survivor can keep every inherited descriptor open.
      for (const pipe of keeper.stdio) pipe?.destroy()
    }
    ready.reject(failure ?? Error('Pi 沙盒未启动'))
    ended.resolve(failure ? null : status)
  }
  function stop() {
    bridge.destroy()
    input.destroy()
    if (phase === 'closing' || phase === 'closed') return
    phase = 'closing'
    clearTimeout(timer)
    if (keeper.connected) keeper.disconnect()
    // A stalled keeper cannot attest cleanup. Revoke locally without killing
    // the only process that can finish the same-sandbox sweep when it resumes.
    timer = setTimeout(() => {
      failure = Error('Pi 沙盒进程回收未能确认：守护超时')
      keeper.unref()
      finish(null)
    }, 5000)
  }
  keeper.on('message', message => {
    if (message === 'ready' && phase === 'opening') {
      clearTimeout(timer)
      phase = 'open'
      ready.resolve()
    } else if (typeof message === 'number') status = message
    else if (typeof message === 'string' && message !== 'ready') failure = Error(message)
  })
  keeper.on('error', error => {
    failure = error
    if (keeper.pid) stop()
    else finish(null)
  })
  keeper.once('exit', finish)
  for (const pipe of [input, output, bridge]) pipe.on('error', stop)
  keeper.stderr!.resume()
  signal.addEventListener('abort', stop, { once: true })
  async function close() {
    stop()
    await ended.promise
    if (failure) throw failure
  }
  try { keeper.send(request) } catch (error) { ready.reject(error) }
  try {
    await ready.promise
    signal.throwIfAborted()
    return { input, output, bridge, exited: ended.promise, close }
  } catch (error) {
    await close()
    signal.throwIfAborted()
    throw error
  }
}
