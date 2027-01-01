import { constants, closeSync, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const board = fileURLToPath(new URL('../../.switchboard/board.sqlite', import.meta.url))
const sessions = resolve(dirname(board), 'sessions')

function sample() {
  if (realpathSync(board) !== board || realpathSync(sessions) !== sessions) throw Error()
  const db = new DatabaseSync(board, { readOnly: true, timeout: 1500 })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA temp_store=MEMORY')
    return db.prepare(`SELECT sessionId, min(file) AS file, count(*) AS refs,
      max(sessionMode IS 'fork') AS fork, count(DISTINCT file) AS files
      FROM runs WHERE sessionId IS NOT NULL AND sessionId != ''
      GROUP BY sessionId ORDER BY refs DESC, sessionId`).all()
  } finally { db.close() }
}

function readSession({ file, sessionId }) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = fstatSync(fd, { bigint: true })
    if (!before.isFile() || before.nlink !== 1n) throw Error()
    const text = readFileSync(fd, 'utf8')
    const after = fstatSync(fd, { bigint: true })
    if (!text.endsWith('\n') || before.mtimeNs !== after.mtimeNs || before.size !== after.size) throw Error()
    const lines = text.slice(0, -1).split('\n')
    const header = JSON.parse(lines.shift())
    if (header.type !== 'session' || header.id !== sessionId) throw Error()
    if (Object.hasOwn(header, 'parentSession')) return null
    const records = []
    let completed = false
    let next = false
    for (const line of lines) {
      const entry = JSON.parse(line)
      if (entry.type === 'session') throw Error()
      if (entry.type === 'custom' && entry.customType === 'switchboard.run') {
        completed = true
        next = false
      }
      if (entry.type === 'custom' && entry.customType === 'switchboard.attempt') {
        next = completed
        completed = false
      }
      if (entry.type !== 'message' || entry.message.role !== 'assistant') continue
      const { provider, model, usage } = entry.message
      records.push({ provider, model, usage, next })
      next = false
    }
    return records
  } finally { closeSync(fd) }
}

function audit() {
  const rows = sample()
  const result = { sessions: rows.length, shared: 0, forks: 0, selected: 0, parents: 0,
    rejected: 0, included: 0, providers: 0, pairs: 0, other: 0, invalid: 0,
    observations: 0, positive: 0, input: 0, cacheRead: 0, cacheWrite: 0,
    nextSessions: 0, nextObservations: 0, nextPositive: 0, nextInput: 0, nextRead: 0, nextWrite: 0 }
  const providers = new Set(), pairs = new Set()
  for (const row of rows) {
    if (row.refs > 1) result.shared++
    if (row.fork) { result.forks++; continue }
    const { file } = row
    if (result.selected >= 40 || row.files !== 1 || dirname(file) !== sessions ||
        resolve(file) !== file || !file.endsWith('.jsonl')) continue
    result.selected++
    let records
    try { records = readSession(row) } catch { result.rejected++; continue }
    if (!records) { result.parents++; continue }
    result.included++
    let counted = false
    for (const { provider, model, usage, next } of records) {
      if (!provider || !model || typeof provider !== 'string' || typeof model !== 'string') {
        result.invalid++; continue
      }
      providers.add(provider)
      pairs.add(JSON.stringify([provider, model]))
      if (provider !== 'openai-codex') { result.other++; continue }
      const { input, cacheRead, cacheWrite } = usage ?? {}
      if (![input, cacheRead, cacheWrite].every(n => Number.isSafeInteger(n) && n >= 0) ||
          input + cacheRead + cacheWrite === 0) { result.invalid++; continue }
      result.observations++
      if (cacheRead > 0) result.positive++
      result.input += input
      result.cacheRead += cacheRead
      result.cacheWrite += cacheWrite
      if (!next) continue
      if (!counted) result.nextSessions++
      counted = true
      result.nextObservations++
      if (cacheRead > 0) result.nextPositive++
      result.nextInput += input
      result.nextRead += cacheRead
      result.nextWrite += cacheWrite
    }
  }
  result.providers = providers.size
  result.pairs = pairs.size
  if (!Object.values(result).every(Number.isSafeInteger)) throw Error()
  return result
}

try { console.log(JSON.stringify(audit())) } catch { process.exitCode = 1 }
