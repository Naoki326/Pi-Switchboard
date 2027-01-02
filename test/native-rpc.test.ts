import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import { test } from 'node:test'
import type { Mail } from '../src/mail.ts'

// Exercise the same dispatch, JSONL transfer and close as the host, against
// the actual isolated CLI. The HTTP fixture records input, not model ability.
test('原生 RPC 交替切换 20 次，回到旧分支不带兄弟或另一话题，关闭后无在写文件', {
  skip: !['darwin', 'linux', 'win32'].includes(process.platform), timeout: 55000,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'native-rpc-'))
  const db = new DatabaseSync(join(dir, 'case.sqlite'))
  const env = process.env
  process.env = { HOME: dir, PI_CODING_AGENT_DIR: dir, SWITCHBOARD_LAB: '1' }
  const requests: string[] = []
  const server = createServer(async (req, res) => {
    requests.push(JSON.stringify(await json(req)))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(`data: {"choices":[{"index":0,"delta":{"content":"回执${requests.length}号"}}]}\n\n`)
    res.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  t.after(() => {
    server.closeAllConnections()
    server.close()
    db.close()
    process.env = env
    rmSync(dir, { recursive: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const lab = { baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'local-only',
    models: [{ id: 'selected', input: ['text'] }] }
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { lab } }))
  const { openPiExecution } = await import('../src/pi-execution.ts')
  const { openRunSession } = await import('../src/run-session.ts')
  const { installMailSessions, openMailSession } = await import('../src/mail-session.ts')
  db.exec(`CREATE TABLE team_changes(id INTEGER PRIMARY KEY, taskId, kind);
    INSERT INTO team_changes VALUES(1,3,'transfer');
    CREATE TABLE run_resources(runId,resourceId,revision);
    CREATE TABLE runs (id TEXT PRIMARY KEY, taskId DEFAULT 3, agentId DEFAULT 7, status DEFAULT 'running',
      file, sessionId, sessionLeaf, sessionFrom, retryOf, contextLost, ownerChangeId DEFAULT 1, promptDeliveryState,
      sourceRunId, access, cwd, parentRunId, resumedFrom, assignment, transferId, role, provider DEFAULT 'lab',
      model DEFAULT 'selected', choice, recovery);
    CREATE TABLE mail (id INTEGER PRIMARY KEY, agentId DEFAULT 7, taskId, runId, fromId, replyTo, question,
      status DEFAULT 'running', sessionId, provider DEFAULT 'lab', model DEFAULT 'selected', role, choice, codexFast DEFAULT 0)`)
  installMailSessions(db)
  const pin = { environment: 'lab-1', method: 'none' }
  const signal = t.signal
  const check = () => signal.throwIfAborted()
  for (let i = 1; i <= 20; i++) {
    const work = i % 2 === 1
    const parent = i <= 2 ? null : i === 5 || i === 6 ? i - 4 : i - 2
    const owner = work ? { kind: 'run' as const, id: `r${i}` } : { kind: 'mail' as const, id: i }
    const text = (work ? '订单' : '报价') + i + '号' + (i === 18 ? 'a'.repeat(90000) : '')
    const opened = await (async () => {
      if (owner.kind === 'run') {
        db.prepare('INSERT INTO runs(id,sessionFrom) VALUES(?,?)').run(owner.id, parent && `r${parent}`)
        return openRunSession(db, dir, dir, owner.id, signal, pin)
      }
      db.prepare('INSERT INTO mail(id,replyTo,question) VALUES(?,?,?)').run(i, parent, text)
      const get = (id: number) => db.prepare('SELECT * FROM mail WHERE id=?').get(id) as unknown as Mail
      const branch: Mail[] = []
      for (let id = parent; id; id = get(id).replyTo) branch.push(get(id))
      return openMailSession(db, dir, dir, get(i), branch, pin)
    })()
    const lease = opened.handoff(check)
    const pi = await openPiExecution({ db, owner, signal, check, provider: 'lab', model: 'selected',
      systemPrompt: '核对当前话题', session: lease.session })
    try {
      assert.equal((await pi.stats()).sessionId, opened.manager.getSessionId())
      if (work) await pi.append('switchboard.attempt', { id: owner.id, hash: createHash('sha256').update(text).digest('hex'), changes: {} })
      else await pi.append('switchboard.mail.begin', i)
      await pi.prompt({ text })
      if (i === 18) await pi.compact()
      const leaf = await pi.append(work ? 'switchboard.run' : 'switchboard.mail', owner.id)
      const restored = await lease.reclaim(pi)
      assert.equal(restored.getLeafId(), leaf)
      const record = db.prepare(work ? 'SELECT file FROM runs WHERE id=?' : 'SELECT sessionFile AS file FROM mail WHERE id=?').get(owner.id)!
      assert.match(readFileSync(String(record.file), 'utf8'), new RegExp(text))
      db.prepare(`UPDATE ${work ? 'runs' : 'mail'} SET sessionLeaf=?,status='succeeded' WHERE id=?`).run(leaf, owner.id)
    } finally { await pi.close() }
    const request = requests.at(i === 18 ? -2 : -1)!
    assert.ok(request.includes(text))
    assert.ok(!request.includes(work ? '报价' : '订单'))
    if (i === 20) assert.match(request, /回执19号/) // The summary was its own model request.
    else if (parent) assert.ok(request.includes(`回执${parent}号`))
    if (i >= 5) assert.doesNotMatch(request, /回执[34]号/)
    assert.equal(db.prepare('SELECT count(*) AS n FROM session_handoffs WHERE receipt IS NULL').get()!.n, 0)
  }
  assert.equal(requests.length, 21)
  assert.equal(db.prepare("SELECT count(*) AS n FROM outbound_attempts WHERE state='finished'").get()!.n, 21)
  assert.equal(db.prepare("SELECT count(*) AS n FROM outbound_attempts WHERE kind='mail' AND owner='18'").get()!.n, 2)
})
