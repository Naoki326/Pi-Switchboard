import { fork } from 'node:child_process'
import type { MergeDraft, Workspace } from './development.ts'
import type { MacOpen } from './apfs-storage.ts'

type Open = [...MacOpen, draft?: MergeDraft]

type Method = Exclude<keyof Workspace, 'base' | 'command'>
type Operation = { [K in Method]: { op: K; args: Parameters<Workspace[K]> } }[Method]
  | { op: 'open'; args: Open }
  | { op: 'command'; script: string; timeout?: number; stream: boolean }
  | { op: 'abort' }
type Request = Operation & { handle: number; seq: number }
type Reply = { seq: number; chunk?: Buffer; result?: unknown; error?: Error }

// The trusted keeper outlives the workbench long enough to reap every workspace.
// Project processes never inherit this IPC.
export function serveWorkspaces(open: (...args: Open) => Promise<Workspace>) {
  const boxes = new Map<number, Promise<Workspace>>()
  const commands = new Map<number, AbortController>()
  function send(reply: Reply) {
    if (process.connected) process.send!(reply, () => {}) // EOF may race a final reply
  }
  async function dispatch(req: Request) {
    const { handle, seq } = req
    if (req.op === 'open') {
      const opening = open(...req.args)
      boxes.set(handle, opening)
      try { return (await opening).base } catch (error) { boxes.delete(handle); throw error }
    }
    const box = await boxes.get(handle)
    if (req.op === 'abort') return commands.get(seq)?.abort()
    if (!box) throw Error('工作区已关闭')
    switch (req.op) {
      case 'close':
        try { return await box.close() } finally { boxes.delete(handle) }
      case 'command': {
        const control = new AbortController()
        commands.set(seq, control)
        try {
          return await box.command(req.script, control.signal, req.timeout,
            req.stream ? chunk => send({ seq, chunk }) : undefined)
        } catch (error) {
          // The caller already has the original abort reason (possibly not
          // serializable). Only acknowledge that exact cancellation as such.
          if (control.signal.aborted && error === control.signal.reason) return
          throw error
        } finally { commands.delete(seq) }
      }
      case 'snapshot': return box.snapshot()
      case 'pin': return box.pin(...req.args)
      case 'commit': return box.commit(...req.args)
      case 'contains': return box.contains(...req.args)
      case 'read': return box.read(...req.args)
      case 'readFile': return box.readFile(...req.args)
      case 'write': return box.write(...req.args)
      case 'access': return box.access(...req.args)
      case 'mkdirParent': return box.mkdirParent(...req.args)
      case 'list': return box.list(...req.args)
      case 'grep': return box.grep(...req.args)
      default: throw Error(`未知工作区操作：${String(req satisfies never)}`)
    }
  }
  process.on('message', (req: Request) => {
    void dispatch(req).then(result => {
      if (req.op !== 'abort') send({ seq: req.seq, result })
    }, error => send({ seq: req.seq, error }))
  })
  process.once('disconnect', () => {
    // Parent died even if it could not run finally. Include opens still in flight.
    void Promise.allSettled([...boxes.values()].map(async opening => (await opening).close()))
  })
}

let shared: ReturnType<typeof keeper> | undefined
function keeper() {
  const child = fork(new URL('./development.ts', import.meta.url), [], {
    env: process.platform === 'win32'
      ? { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP }
      : { PATH: '/usr/bin:/bin', SWITCHBOARD_MAC_BROWSERS: process.env.SWITCHBOARD_MAC_BROWSERS },
    execArgv: [], serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: true,
  })
  let next = 0
  let users = 0
  const pending = new Map<number, (reply: Reply) => void>()
  child.on('message', (reply: Reply) => pending.get(reply.seq)?.(reply))
  function lost() {
    if (shared === instance) shared = undefined
    const error = Error('沙盒初始化失败或 Node 工作区管理进程异常退出')
    for (const [seq, finish] of pending) finish({ seq, error })
  }
  child.on('error', lost).once('disconnect', lost).once('exit', lost)
  const instance = {
    acquire() {
      users++
      const handle = ++next
      async function call<T>(operation: Operation, signal?: AbortSignal, stream?: (data: Buffer) => void) {
        signal?.throwIfAborted()
        const seq = ++next
        const abort = () => {
          if (child.connected) child.send({ handle, seq, op: 'abort' }, () => {})
        }
        try {
          return await new Promise<T>((resolve, reject) => {
            pending.set(seq, reply => {
              if (reply.chunk) return stream?.(reply.chunk)
              pending.delete(seq)
              if (reply.error) reject(reply.error)
              else if (signal?.aborted) reject(signal.reason)
              else resolve(reply.result as T)
            })
            signal?.addEventListener('abort', abort, { once: true })
            child.send({ handle, seq, ...operation }, error => { if (error) reject(error) })
          })
        } finally {
          pending.delete(seq)
          signal?.removeEventListener('abort', abort)
        }
      }
      function release() {
        if (--users) return
        if (shared === instance) shared = undefined
        if (child.connected) child.disconnect()
      }
      return { call, release }
    },
  }
  return instance
}

export async function managedWorkspace(...args: Open): Promise<Workspace> {
  const { call, release } = (shared ??= keeper()).acquire()
  let base: string
  try { base = await call<string>({ op: 'open', args }) }
  catch (error) { release(); throw error }
  let closing: Promise<void> | undefined
  return {
    base,
    close: () => closing ??= call<void>({ op: 'close', args: [] }).finally(release),
    command: (script, signal, timeout, stream) => call({ op: 'command', script, timeout, stream: !!stream }, signal, stream),
    snapshot: () => call({ op: 'snapshot', args: [] }),
    pin: (...args) => call({ op: 'pin', args }),
    commit: (...args) => call({ op: 'commit', args }),
    contains: (...args) => call({ op: 'contains', args }),
    read: (...args) => call({ op: 'read', args }),
    readFile: (...args) => call({ op: 'readFile', args }),
    write: (...args) => call({ op: 'write', args }),
    access: (...args) => call({ op: 'access', args }),
    mkdirParent: (...args) => call({ op: 'mkdirParent', args }),
    list: (...args) => call({ op: 'list', args }),
    grep: (...args) => call({ op: 'grep', args }),
  }
}
