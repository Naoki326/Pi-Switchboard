import { fork } from 'node:child_process'
import type { Duplex, Readable, Writable } from 'node:stream'
import type { MethodPackage } from './method-package.ts'
import type { MethodSnapshot, WorkerFile } from './pi-method-box.ts'

export type PiIsolation = {
  method?: { root: string; entry: string } & WorkerFile
  input: Writable
  output: Readable
  bridge: Duplex
  exited: Promise<number | null>
  bindBlank?(): Promise<void>
  close(): Promise<void>
}

export type PiExecutionBox = {
  kind: 'execution'
  session?: string
  blankUntil?: bigint
  codemode?: boolean
  skill?: { name: string; content: string }
  methodPackage?: MethodPackage
}

export type PiPreparation = Omit<PiExecutionBox, 'methodPackage'> & { methodPackage?: MethodSnapshot }
export type PiReady = { type: 'ready'; method?: PiIsolation['method'] } | { type: 'bound' }

async function preparation(options?: PiExecutionBox): Promise<'trial' | PiPreparation> {
  if (options === undefined) return 'trial'
  const { kind, session, skill, methodPackage } = options
  if (kind !== 'execution' || (session !== undefined && typeof session !== 'string')) throw Error('Pi 执行参数无效')
  const codemode = options.codemode === true
  if (methodPackage !== undefined) {
    if (skill !== undefined) throw Error('Pi 只能指定一个方法入口')
    const { methodSnapshot } = await import('./pi-method-box.ts')
    try {
      return { kind, session, codemode, methodPackage: methodSnapshot(methodPackage) }
    } catch {
      const revision = methodPackage?.revision
      if (!/^[a-f0-9]{64}$/.test(revision)) throw Error('Pi 方法包修订无效')
      throw Error(`无法核对 Pi 方法包修订：${revision}`)
    }
  }
  if (skill === undefined) return { kind, session, codemode, blankUntil: options.blankUntil }
  const { name, content } = skill
  if (typeof name !== 'string' || typeof content !== 'string') throw Error('Pi 方法参数无效')
  return { kind, session, codemode, skill: { name, content } }
}

export async function openPiIsolation(signal: AbortSignal, options?: PiExecutionBox): Promise<PiIsolation> {
  signal.throwIfAborted()
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) {
    throw Error(`Pi 隔离不可用：${process.platform} 尚未通过原生沙盒与回收验证`)
  }
  const windows = process.platform === 'win32' ? await import('./wsl-keeper.ts') : undefined
  const request = await preparation(options)
  signal.throwIfAborted()
  const keeper = windows
    ? windows.wslKeeper('pi-keeper.ts')
    : fork(new URL('./pi-keeper.ts', import.meta.url), [], {
        cwd: '/', env: {}, execArgv: [], detached: true, serialization: 'advanced',
        stdio: ['pipe', 'pipe', 'pipe', 'ipc', 'ignore', 'pipe'],
      })
  const input = keeper.stdin!
  const output = keeper.stdout!
  const bridge = keeper.stdio.at(5) as Duplex
  const ready = Promise.withResolvers<PiIsolation['method']>()
  const ended = Promise.withResolvers<number | null>()
  let binding: PromiseWithResolvers<void> | undefined
  let phase: 'opening' | 'open' | 'closing' | 'closed' = 'opening'
  let status: number | null = null
  let failure: Error | undefined
  let timer = setTimeout(() => {
    failure = Error('Pi 隔离不可用：守护启动超时')
    stop()
  }, 5000)

  function finish(code: number | null) {
    if (phase === 'closed') return
    if (code !== 0) failure ??= Error(windows && phase === 'opening'
      ? 'Pi 隔离不可用：请检查 Ubuntu WSL 2 和预置的 Switchboard 运行时'
      : 'Pi 沙盒进程回收未能确认')
    phase = 'closed'
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    if (failure) {
      // An unverified survivor can keep every inherited descriptor open.
      for (const pipe of keeper.stdio) pipe?.destroy()
    }
    ready.reject(failure ?? Error('Pi 沙盒未启动'))
    binding?.reject(failure ?? Error('Pi 备用箱已失效'))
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
  const events: NodeJS.EventEmitter = keeper
  events.on('message', (message: string | number | PiReady) => {
    if (typeof message === 'object' && message.type === 'ready' && phase === 'opening') {
      clearTimeout(timer)
      phase = 'open'
      ready.resolve(message.method)
    } else if (typeof message === 'object' && message.type === 'bound' && phase === 'open') binding?.resolve()
    else if (typeof message === 'number') status = message
    else if (typeof message === 'string') failure = Error(message)
  })
  events.on('error', error => {
    failure = error
    if (keeper.pid) stop()
    else finish(null)
  })
  events.once('exit', finish)
  for (const pipe of [input, output, bridge]) pipe.on('error', stop)
  keeper.stderr!.resume()
  signal.addEventListener('abort', stop, { once: true })
  async function close() {
    stop()
    await ended.promise
    if (failure) throw failure
  }
  async function bindBlank() {
    if (binding || phase !== 'open' || !keeper.connected) throw Error('Pi 备用箱已失效或已绑定')
    binding = Promise.withResolvers<void>()
    try { keeper.send('bind') } catch (error) { binding.reject(error) }
    await binding.promise
  }
  try { keeper.send(request) } catch (error) { ready.reject(error) }
  try {
    const method = await ready.promise
    signal.throwIfAborted()
    return { input, output, bridge, exited: ended.promise, close, method,
      bindBlank: request !== 'trial' && request.blankUntil !== undefined ? bindBlank : undefined }
  } catch (error) {
    await close()
    signal.throwIfAborted()
    throw error
  }
}
