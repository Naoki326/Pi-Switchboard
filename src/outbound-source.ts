import type { DatabaseSync } from 'node:sqlite'

// Only fold the IPv4-mapped prefix. A DNS name can identify a different
// provider even when it resolves to the same host. Never rewrite the request.
export function outboundSource(target: string | URL) {
  const url = new URL(target)
  // URL serializes both dotted and hexadecimal mapped literals as two words.
  const mapped = /^\[::ffff:([\da-f]+):([\da-f]+)\]$/.exec(url.hostname)
  if (mapped) {
    const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16)
    url.hostname = [high >> 8, high & 255, low >> 8, low & 255].join('.')
  }
  return url.origin
}

export function mergeMappedSources(db: DatabaseSync) {
  const aliases = db.prepare(`SELECT source FROM outbound_sources WHERE instr(source, '://[::ffff:') > 0`).all()
  if (!aliases.length) return
  db.exec('SAVEPOINT merge_mapped_sources')
  try {
    // Keep the existing IPv4 label if both existed. Otherwise carry the old
    // mapped label forward. No attempt, receipt, or backoff timestamp is dropped.
    const moveLabel = db.prepare('UPDATE OR IGNORE outbound_sources SET source=? WHERE source=?')
    const moveAttempts = db.prepare('UPDATE outbound_attempts SET source=? WHERE source=?')
    for (const row of aliases) {
      const alias = String(row.source)
      const source = outboundSource(alias)
      if (source === alias) continue
      moveLabel.run(source, alias)
      moveAttempts.run(source, alias)
    }
    db.exec('RELEASE merge_mapped_sources')
  } catch (error) {
    db.exec('ROLLBACK TO merge_mapped_sources; RELEASE merge_mapped_sources')
    throw error
  }
}
