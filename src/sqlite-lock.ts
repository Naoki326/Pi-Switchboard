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

export async function finishFailure(db: DatabaseSync, target: { runId: string } | { mailId: number },
  reason: string, signal: AbortSignal, timedOut: boolean): Promise<'failed' | 'stopped'> {
  for (let wait = 50; ; wait = Math.min(wait * 2, 1000)) {
    const status = signal.aborted && !timedOut ? 'stopped' : 'failed'
    db.exec('PRAGMA busy_timeout=0')
    try {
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
