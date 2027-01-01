import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { Mail } from '../src/mail.ts'

const isolated = { skip: process.platform !== 'darwin', timeout: 15000 }
async function lab(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-business-'))
  const db = new DatabaseSync(join(dir, 'case.sqlite'))
  const env = process.env
  process.env = { HOME: dir, PI_CODING_AGENT_DIR: dir, SWITCHBOARD_LAB: '1' }
  const requests: string[] = []
  const server = createServer(async (req, res) => {
    requests.push(JSON.stringify(await json(req)))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: {"choices":[{"index":0,"delta":{"content":"报价有效"}}]}\n\n')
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
  const provider = { baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'local-only',
    models: [{ id: 'selected', input: ['text'] }] }
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { lab: provider } }))
  const { preparePiBusiness } = await import('../src/pi-business.ts')
  const { installMailSessions, openMailSession } = await import('../src/mail-session.ts')
  db.exec(`CREATE TABLE team_changes(id INTEGER PRIMARY KEY, taskId, kind);
    CREATE TABLE runs(id TEXT, sessionId, file, status);
    CREATE TABLE mail(id INTEGER PRIMARY KEY, agentId DEFAULT 7, taskId, runId, fromId, replyTo, question,
      status DEFAULT 'running', sessionId, provider DEFAULT 'lab', model DEFAULT 'selected', role, choice, codexFast DEFAULT 0);
    INSERT INTO mail(id,question) VALUES(1,'/skill:quote 核对报价')`)
  installMailSessions(db)
  const mail = db.prepare('SELECT * FROM mail WHERE id=1').get() as unknown as Mail
  const input = { db, dir, cwd: dir, owner: { kind: 'mail' as const, id: 1 }, scope: { kind: 'mail' as const, id: 1 },
    signal: t.signal, check: () => t.signal.throwIfAborted(), provider: 'lab', model: 'selected', systemPrompt: '核对当前话题' }
  return { preparePiBusiness, openMailSession, input, mail, db, dir, requests, provider }
}

test('拿错另一封信的写者或模型时不启动投递', isolated, async t => {
  const { preparePiBusiness, openMailSession, input, db, dir, requests } = await lab(t)
  db.exec(`INSERT INTO mail(id,question) VALUES(2,'其他私信')`)
  const other = db.prepare('SELECT * FROM mail WHERE id=2').get() as unknown as Mail
  const business = await preparePiBusiness(input)
  try {
    const opened = openMailSession(db, dir, dir, other, [], business.pin)
    await assert.rejects(business.run(opened, [], async pi => pi.prompt({ text: other.question })), /本次派发与会话不符/)
    assert.equal(requests.length, 0)
    db.exec(`UPDATE mail SET model='other' WHERE id=1`)
    await assert.rejects(preparePiBusiness(input), /派发模型/)
  } finally { await business.close() }
})

test('缺少结束标记不能确认成功，也不能第二次调用', isolated, async t => {
  const { preparePiBusiness, openMailSession, input, mail, db, dir, requests } = await lab(t)
  const business = await preparePiBusiness(input)
  const opened = openMailSession(db, dir, dir, mail, [], business.pin)
  try {
    await assert.rejects(business.run(opened, [], async pi => {
      await pi.append('switchboard.mail.begin', mail.id)
      return pi.prompt({ text: mail.question })
    }), /未核实本次派发结束/)
    await assert.rejects(business.run(opened, [], async pi => pi.prompt({ text: mail.question })), /本次执行已结束/)
    assert.equal(requests.length, 1)
    assert.equal(db.prepare('SELECT receipt FROM session_handoffs').get()!.receipt, null)
  } finally { await business.close() }
})

test('停止撤回派发，关闭后不接受原生叶也不能再发', isolated, async t => {
  const { preparePiBusiness, openMailSession, input, mail, db, dir, requests } = await lab(t)
  const controller = new AbortController()
  const business = await preparePiBusiness({ ...input, signal: controller.signal })
  const opened = openMailSession(db, dir, dir, mail, [], business.pin)
  let retry: (() => Promise<unknown>) | undefined
  try {
    await assert.rejects(business.run(opened, [], async pi => {
      retry = () => pi.prompt({ text: '迟到的输入' })
      await pi.append('switchboard.mail.begin', mail.id)
      await pi.prompt({ text: mail.question })
      await pi.append('switchboard.mail', mail.id)
      controller.abort(Error('停止报价'))
    }), /停止报价/)
    assert.ok(retry)
    await assert.rejects(retry())
    assert.equal(requests.length, 1)
    assert.equal(db.prepare('SELECT receipt FROM session_handoffs').get()!.receipt, null)
  } finally { await business.close() }
})

test('私聊原文单投，原生标记写回后才返回叶和结果', isolated, async t => {
  const { preparePiBusiness, openMailSession, input, mail, db, dir, requests } = await lab(t)
  const events: string[] = []
  const business = await preparePiBusiness({ ...input, options: { instructions: '单位为元' }, onEvent: event => events.push(event.type) })
  try {
    const opened = openMailSession(db, dir, dir, mail, [], business.pin)
    const { value, restored } = await business.run(opened, [], async (pi, compact) => {
      await compact(null)
      await pi.append('switchboard.mail.begin', mail.id)
      await pi.prompt({ text: mail.question })
      return pi.append('switchboard.mail', mail.id)
    })
    assert.equal(restored.getLeafId(), value)
    assert.ok(events.includes('agent_settled'))
    const file = db.prepare('SELECT sessionFile FROM mail WHERE id=1').get()!.sessionFile
    const persisted = readFileSync(String(file), 'utf8')
    assert.match(persisted, /报价有效/)
    assert.doesNotMatch(persisted, /local-only/)
    assert.equal(requests.length, 1)
    assert.match(requests[0], /\/skill:quote 核对报价/)
    assert.match(requests[0], /单位为元/)
  } finally { await business.close() }
})
