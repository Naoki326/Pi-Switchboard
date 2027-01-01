import { createPublicKey, verify, type KeyObject } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Dispatcher } from 'undici'

type Issuer = { directory: string; key: KeyObject; pin: string }
type Pending = { attemptId: string; providerRef: string | null; token: string | null; pin: string | null }

function issuers() {
  const sources = new Map<string, Issuer>()
  const settings = process.env.SWITCHBOARD_MODEL_RECEIPTS
  if (!settings) return sources
  try {
    const entries = JSON.parse(settings)
    if (!Array.isArray(entries)) throw Error()
    for (const { source, directory, publicKey } of entries) {
      const url = new URL(source)
      if (!['https:', 'http:'].includes(url.protocol) || source !== url.origin || sources.has(source) ||
          !isAbsolute(directory) || typeof publicKey !== 'string' || !publicKey.startsWith('-----BEGIN PUBLIC KEY-----')) throw Error()
      const key = createPublicKey(publicKey)
      if (key.asymmetricKeyType !== 'ed25519') throw Error()
      sources.set(source, { directory, key, pin: key.export({ type: 'spki', format: 'pem' }).toString() })
    }
  } catch {
    console.warn('模型终止凭据来源配置无效，未启用自动核查')
    sources.clear()
  }
  return sources
}

async function verified(issuer: Issuer, source: string, token: string, ref: string) {
  // Only the host-generated token selects a file. No provider paths, URLs or executable adapters.
  const file = await open(join(issuer.directory, `${token}.sig`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size !== 64) return false
    const signature = Buffer.alloc(65)
    const { bytesRead } = await file.read(signature)
    const payload = JSON.stringify(['switchboard.outbound.v1', source, token, ref, 'finished'])
    return bytesRead === 64 && verify(null, Buffer.from(payload), issuer.key, signature.subarray(0, 64))
  } finally {
    await file.close()
  }
}

export function reconciliation(db: DatabaseSync, confirm: (attemptId: string, source: string, ref: string) => void) {
  const sources = issuers()
  const checking = new Set<string>()
  db.exec(`CREATE TABLE IF NOT EXISTS outbound_bindings (
    attemptId TEXT PRIMARY KEY REFERENCES outbound_attempts(attemptId), token TEXT NOT NULL UNIQUE, pin TEXT NOT NULL
  ) STRICT`)
  const unknown = db.prepare(`SELECT a.attemptId,a.providerRef,b.token,b.pin FROM outbound_attempts a
    LEFT JOIN outbound_bindings b USING(attemptId) WHERE a.source=? AND a.state='unknown'`)

  function attach(source: string, attemptId: string, options: Dispatcher.DispatchOptions) {
    const issuer = sources.get(source)
    if (!issuer) return options
    const headers = options.headers
    if (headers && (Symbol.iterator in headers || Object.keys(headers).some(k => k.toLowerCase() === 'x-switchboard-attempt'))) return options
    const token = crypto.randomUUID()
    db.prepare('INSERT INTO outbound_bindings(attemptId,token,pin) VALUES(?,?,?)').run(attemptId, token, issuer.pin)
    return { ...options, headers: { ...headers, 'x-switchboard-attempt': token } }
  }

  function check(source: string) {
    const issuer = sources.get(source)
    if (!issuer) return false
    if (checking.has(source)) return true
    const rows = (unknown.all(source) as Pending[]).filter(row => row.providerRef && row.token && row.pin === issuer.pin)
    if (!rows.length) return false
    checking.add(source)
    void Promise.all(rows.map(async row => {
      const ok = await verified(issuer, source, row.token!, row.providerRef!).catch(() => false)
      if (ok && db.isOpen) confirm(row.attemptId, source, row.providerRef!)
    })).finally(() => checking.delete(source))
    return true
  }

  for (const source of sources.keys()) check(source)
  return { attach, check }
}
