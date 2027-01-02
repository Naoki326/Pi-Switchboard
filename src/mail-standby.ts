import { lstatSync } from 'node:fs'
import type { Socket } from 'node:net'
import { availableParallelism, totalmem } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { openPiIsolation } from './pi-isolate.ts'
import type { PiExecutionOptions } from './pi-execution.ts'

// Budget one pair of cores and 4 GiB of machine RAM per speculative launch.
const capacity = Math.min(4, Math.floor(availableParallelism() / 2), Math.floor(totalmem() / 2 ** 32))
const lifetime = 1500

export function mailStandby(db: DatabaseSync, dir: string) {
  type Slot = ReturnType<typeof create>
  const idle = new Set<Slot>()
  const live = new Set<Slot>()
  const cold = new Set<AbortSignal>()
  let stopped = false

  function create() {
    const manager = SessionManager.create(dir, join(dir, 'sessions'))
    const { type, id, version, timestamp } = manager.getHeader()!
    const session = JSON.stringify({ type, id, version, timestamp, cwd: '.' }) + '\n'
    const controller = new AbortController()
    const blankUntil = process.hrtime.bigint() + BigInt(lifetime) * 1_000_000n
    const opening = openPiIsolation(controller.signal, { kind: 'execution', session, codemode: true, blankUntil })
    const timer = setTimeout(discard, lifetime)
    let closing: Promise<void> | undefined
    function close() {
      if (closing) return closing
      idle.delete(slot)
      clearTimeout(timer)
      controller.abort()
      closing = opening.then(box => box.close(), error => {
        if (error !== controller.signal.reason) throw error
      }).then(() => { live.delete(slot) })
      // A failed sweep cannot free capacity, or change an unrelated letter's outcome.
      closing.catch(() => { stopped = true })
      return closing
    }
    function discard() { void close() }
    function expired() { return process.hrtime.bigint() >= blankUntil }
    function take(mailId: number, signal: AbortSignal) {
      const file = manager.getSessionFile()!
      if (!idle.delete(slot) || expired() || lstatSync(file, { throwIfNoEntry: false }) ||
          db.prepare(`SELECT 1 FROM session_handoffs WHERE sessionId=? OR file=?
            UNION ALL SELECT 1 FROM mail WHERE sessionId=? OR sessionFile=?
            UNION ALL SELECT 1 FROM runs WHERE sessionId=? OR file=? LIMIT 1`).get(id, file, id, file, id, file)) {
        throw Error('Pi 备用会话已过期或已占用')
      }
      signal.addEventListener('abort', discard, { once: true })
      let bound = false
      async function bind(options: PiExecutionOptions, stop: AbortSignal, verifyWriter: () => void) {
        if (bound || closing || expired() || options.db !== db || options.owner.kind !== 'mail' || options.owner.id !== mailId ||
            options.session !== session || options.skill || options.methodPackage || options.codemode !== true) {
          throw Error('Pi 备用会话与派发不符或已失效')
        }
        bound = true
        stop.throwIfAborted()
        stop.addEventListener('abort', discard, { once: true })
        const box = await opening
        stop.throwIfAborted()
        signal.throwIfAborted()
        if (closing || expired() || !box.bindBlank || box.method || box.bridge.destroyed || box.output.destroyed || box.input.destroyed ||
            (box.bridge as Socket).bytesRead !== 0 || (box.bridge as Socket).bytesWritten !== 0 ||
            (box.output as Socket).bytesRead !== 0 || (box.input as Socket).bytesWritten !== 0) throw Error('Pi 备用箱已失效或非空')
        verifyWriter()
        await box.bindBlank()
        stop.throwIfAborted()
        return box
      }
      function configure() {
        if (!bound || closing || expired()) throw Error('Pi 备用会话已过期')
        clearTimeout(timer)
      }
      return { manager, bind, configure }
    }
    const slot = { take, close, expired }
    idle.add(slot)
    live.add(slot)
    opening.then(box => box.exited.then(() => { if (idle.has(slot)) discard() }), discard)
    return slot
  }

  function begin(database: DatabaseSync, cwd: string, mailId: number, signal: AbortSignal) {
    if (!['darwin', 'linux'].includes(process.platform) || stopped || capacity < 2 || db !== database || dir !== cwd) return
    signal.throwIfAborted()
    for (const item of idle) if (item.expired()) void item.close()
    const slot = idle.values().next().value
    if (!slot) cold.add(signal)
    try {
      const claim = slot?.take(mailId, signal)
      function configured() {
        setImmediate(() => {
          if (stopped || signal.aborted) return
          const target = claim ? Math.min(3, idle.size + 2) : 1
          try {
            while (idle.size < target && live.size + cold.size < capacity && process.availableMemory() >= 2 ** 30) create()
          } catch { stopped = true }
        })
      }
      function close() {
        if (slot) return slot.close()
        cold.delete(signal)
      }
      return { claim, configured, close }
    } catch (error) {
      void slot?.close()
      throw error
    }
  }
  async function shutdown() {
    stopped = true
    await Promise.allSettled([...live].map(slot => slot.close()))
  }
  return { begin, shutdown }
}

export type MailStandby = ReturnType<typeof mailStandby>
export type MailStart = NonNullable<ReturnType<MailStandby['begin']>>
