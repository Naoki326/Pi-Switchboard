import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

export const busyTimeout = 150

// Telemetry cannot use the business write timeout on every event. Restore the
// connection's previous policy synchronously, even inside test/maintenance hosts.
export function sampleNow(db: DatabaseSync, write: () => void) {
  const previous = Number(db.prepare('PRAGMA busy_timeout').get()!.timeout)
  db.exec('PRAGMA busy_timeout=0')
  try { write() }
  finally { db.exec(`PRAGMA busy_timeout=${previous}`) }
}

export function isSqliteBusy(error: unknown) {
  if (!(error instanceof Error) || !('errcode' in error) || typeof error.errcode !== 'number') return false
  const primary = error.errcode & 0xff
  return primary === 5 || primary === 6 // SQLITE_BUSY, SQLITE_LOCKED and their extended codes
}

type PendingWrite = { key: string; flush: () => void }
const pendingLedger = new WeakMap<DatabaseSync, Set<PendingWrite>>()

// Only retry accounting writes, never the operation that produced them.
export function retryLedgerWrite(db: DatabaseSync, key: string, write: () => void, warning: string) {
  const pending = pendingLedger.get(db) ?? new Set<PendingWrite>()
  pendingLedger.set(db, pending)
  const entry = { key, flush }
  pending.add(entry)
  let wait = 50
  let timer = setTimeout(retry, wait).unref()
  function flush() {
    try { write() }
    catch (error) {
      if (isSqliteBusy(error)) throw error
      console.warn(warning)
    }
    clearTimeout(timer)
    pending.delete(entry)
  }
  function retry() {
    if (!db.isOpen) return pending.delete(entry)
    try { sampleNow(db, flush) }
    catch (error) {
      if (!isSqliteBusy(error)) throw error
      wait = Math.min(1000, wait * 2)
      timer = setTimeout(retry, wait).unref()
    }
  }
}

// Unref'ed timers may never fire once the server closes. Try each pending write
// once without waiting for readers or changing the existing retry schedule.
export function flushLedgerOnShutdown(db: DatabaseSync) {
  for (const entry of pendingLedger.get(db) ?? []) {
    try { sampleNow(db, entry.flush) }
    catch (error) {
      if (!isSqliteBusy(error)) throw error
      console.warn('关服时数据库仍被锁定，账本未能写入')
    }
  }
}

export async function finishFailure(db: DatabaseSync, target: { runId: string } | { mailId: number },
  reason: string, signal: AbortSignal, timedOut: boolean): Promise<'failed' | 'stopped'> {
  const key = 'runId' in target ? `run:${target.runId}` : `mail:${target.mailId}`
  for (let wait = 50; ; wait = Math.min(wait * 2, 1000)) {
    const status = signal.aborted && !timedOut ? 'stopped' : 'failed'
    db.exec('PRAGMA busy_timeout=0')
    try {
      // A caller can close the service as soon as it sees the terminal status.
      for (const entry of pendingLedger.get(db) ?? []) if (entry.key === key) entry.flush()
      if ('runId' in target) {
        db.prepare("UPDATE runs SET status=?,error=?,endedAt=? WHERE id=? AND status='running'")
          .run(status, reason, new Date().toISOString(), target.runId)
      } else {
        db.prepare("UPDATE mail SET status=?,error=? WHERE id=? AND status IN ('running','queued')")
          .run(status, status === 'stopped' ? null : reason, target.mailId)
      }
      return status
    } catch (error) {
      if (!isSqliteBusy(error)) throw error
    } finally {
      db.exec(`PRAGMA busy_timeout=${busyTimeout}`)
    }
    await delay(wait)
  }
}
