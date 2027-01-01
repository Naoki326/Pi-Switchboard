import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Dispatcher } from 'undici'

type Issuer = { source: string; directory: string; key: KeyObject; pin: string }
type Pending = { attemptId: string; providerRef: string | null; token: string | null; pin: string | null; duplicate: number }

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
      const pin = createHash('sha256').update(source).update(key.export({ type: 'spki', format: 'der' })).digest('hex')
      sources.set(source, { source, directory, key, pin })
    }
  } catch {
    console.warn('模型终止凭据来源配置无效，未启用自动核查')
    sources.clear()
  }
  return sources
}

async function verified(issuer: Issuer, token: string, ref: string) {
  // Only the host-generated token selects a file. No provider paths, URLs or executable adapters.
  const file = await open(join(issuer.directory, `${token}.sig`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size !== 64) return false
    const signature = Buffer.alloc(65)
    const { bytesRead } = await file.read(signature)
    const payload = JSON.stringify(['switchboard.outbound.v1', issuer.source, token, ref, 'finished'])
    return bytesRead === 64 && verify(null, Buffer.from(payload), issuer.key, signature.subarray(0, 64))
  } finally {
    await file.close()
  }
}

export function reconciliation(db: DatabaseSync, confirm: (attemptId: string, source: string, ref: string) => void) {
  const sources = issuers()
  const pinned = new Map(Array.from(sources.values(), issuer => [issuer.pin, issuer]))
  const checking = new Set<string>()
  db.exec(`CREATE TABLE IF NOT EXISTS outbound_bindings (
    attemptId TEXT PRIMARY KEY REFERENCES outbound_attempts(attemptId), token TEXT NOT NULL UNIQUE, pin TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS outbound_unknown ON outbound_attempts(source) WHERE state='unknown'`)
  const unknown = db.prepare(`SELECT a.attemptId,a.providerRef,b.token,b.pin,
    EXISTS (SELECT 1 FROM outbound_attempts other WHERE other.source=a.source
      AND other.providerRef=a.providerRef AND other.attemptId<>a.attemptId) AS duplicate
    FROM outbound_attempts a LEFT JOIN outbound_bindings b USING(attemptId) WHERE a.source=? AND a.state='unknown'`)

  function attach(attemptId: string, options: Dispatcher.DispatchOptions) {
    if (!sources.size) return options
    // Capacity aliases do not authorize forwarding a token to another origin.
    const issuer = sources.get(new URL(String(options.origin)).origin)
    if (!issuer) return options
    const headers = options.headers
    if (headers && (Symbol.iterator in headers || Object.keys(headers).some(k => k.toLowerCase() === 'x-switchboard-attempt'))) return options
    const token = crypto.randomUUID()
    db.prepare('INSERT INTO outbound_bindings(attemptId,token,pin) VALUES(?,?,?)').run(attemptId, token, issuer.pin)
    return { ...options, headers: { ...headers, 'x-switchboard-attempt': token } }
  }

  function pending(source: string) {
    return (unknown.all(source) as Pending[]).map(({ attemptId, providerRef, token, pin, duplicate }) => {
      const blocked = '无法自动核查，也无法自动解除占位。'
      if (!providerRef) return { attemptId, reason: '缺少有效且唯一的提供方请求编号，' + blocked }
      if (duplicate) return { attemptId, reason: '同源提供方请求编号重复，' + blocked }
      if (!token || !pin) return { attemptId, reason: '发送时未绑定可信终止凭据，' + blocked }
      const issuer = pinned.get(pin)
      if (!issuer) return { attemptId, reason: '须恢复原来源的签名核查配置，重启后复查。核实签名终止凭据后才解除占位。' }
      return { attemptId, issuer, token, providerRef }
    })
  }

  function condition(source: string, attemptId?: string) {
    const reasons = pending(source).filter(row => !attemptId || row.attemptId === attemptId)
      .map(row => row.reason ?? '等待占位请求的签名终止凭据，核实后才解除占位。重启或同源争用时复查，排队等空位期间持续核查。')
    return [...new Set(reasons)].join('\n') || undefined
  }

  function check(source: string) {
    if (!sources.size) return false
    if (checking.has(source)) return true
    const rows = pending(source).filter(row => row.issuer !== undefined)
    if (!rows.length) return false
    checking.add(source)
    async function read() {
      for (const row of rows) {
        if (!db.isOpen) break
        const ok = await verified(row.issuer, row.token, row.providerRef).catch(() => false)
        if (ok && db.isOpen) confirm(row.attemptId, source, row.providerRef)
      }
    }
    void read().catch(() => console.warn('未能完成模型终止核查')).finally(() => checking.delete(source))
    return true
  }

  if (sources.size) {
    for (const row of db.prepare("SELECT DISTINCT source FROM outbound_attempts WHERE state='unknown'").all()) check(String(row.source))
  }
  return { attach, check, condition }
}
