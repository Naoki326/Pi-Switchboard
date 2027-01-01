import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import express from 'express'
import { InMemoryCredentialStore, InMemoryModelsStore } from '@earendil-works/pi-ai'
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent'
import { mountUsage, trackUsage, type UsageReport } from '../src/usage.ts'

async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function board(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY, taskId INTEGER, sessionId TEXT);
    CREATE TABLE mail(id INTEGER PRIMARY KEY, taskId INTEGER, sessionId TEXT);
    PRAGMA user_version=13`)
  const app = express()
  mountUsage(app, db)
  const url = await listen(t, createServer(app))
  async function get(path: string): Promise<UsageReport> {
    const response = await fetch(`${url}/api/usage/${path}`, { signal: AbortSignal.timeout(3000) })
    assert.equal(response.status, 200)
    const payload = await response.text()
    assert.doesNotMatch(payload, /PRIVATE/)
    return JSON.parse(payload)
  }
  return { db, get }
}

const cached = { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 60, cache_write_tokens: 5 } }

async function loopback(t: TestContext) {
  const requests: { messages: { role: string }[]; stream_options: { include_usage: boolean } }[] = []
  const base = await listen(t, createServer(async (req, res) => {
    const body = await json(req) as typeof requests[number]
    requests.push(body)
    const usage = JSON.stringify(body.messages.at(-1)).includes('no-usage') ? undefined : cached
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const chunk = { id: 'chatcmpl-id', object: 'chat.completion.chunk', created: 1, model: 'probe', usage,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'PRIVATE' }, finish_reason: 'stop' }] }
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  }))
  const cwd = '/nonexistent-usage-test'
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false })
  t.after(() => modelRuntime.dispose())
  modelRuntime.registerProvider('usage-loopback', { api: 'openai-completions', apiKey: 'loopback-only', baseUrl: base + '/v1',
    models: [{ id: 'probe', name: 'probe', reasoning: false, input: ['text'], contextWindow: 100000, maxTokens: 512,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] })
  const model = modelRuntime.getModel('usage-loopback', 'probe')
  assert.ok(model)
  async function open() {
    const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 } })
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, noExtensions: true,
      noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true, systemPrompt: 'PRIVATE probe' })
    await resourceLoader.reload()
    const { session } = await createAgentSession({ cwd, agentDir: cwd, modelRuntime, model, settingsManager,
      resourceLoader, sessionManager: SessionManager.inMemory(cwd), noTools: 'builtin' })
    t.after(() => session.dispose())
    return session
  }
  return { open, requests }
}

test('real SDK sends history but no usage is not zero, and reused sessions count only new entries', { timeout: 12000 }, async t => {
  const { db, get } = await board(t)
  const { open, requests } = await loopback(t)
  const session = await open()
  db.exec('INSERT INTO mail VALUES(1,NULL,NULL),(2,NULL,NULL),(3,NULL,NULL)')
  const first = trackUsage(db, session, 'mail', 1)
  await session.prompt('PRIVATE no-usage')
  const answer = session.messages.findLast(m => m.role === 'assistant')
  assert.equal(answer?.stopReason, 'stop', answer?.errorMessage)
  first()
  first()
  const unknown = await get('mail/1')
  assert.equal(unknown.single.replies, 1)
  assert.equal(unknown.single.total, null)
  assert.equal(unknown.single.cost, null)
  assert.equal(unknown.single.hitRate, null)
  const second = trackUsage(db, session, 'mail', 2)
  await session.prompt('PRIVATE second')
  assert.deepEqual(requests[1].messages.map(m => m.role), ['system', 'user', 'assistant', 'user'])
  assert.equal(requests[1].stream_options.include_usage, true)
  assert.equal((await get('mail/2')).single.running, 1)
  second()
  const { single, reused, session: all, task } = await get('mail/2')
  assert.equal(task, null)
  assert.equal(reused, true)
  assert.equal(single.input, 35)
  assert.equal(single.output, 7)
  assert.equal(single.cacheWrite, 5)
  assert.equal(single.cacheRead, 60)
  assert.equal(single.hitRate, 0.6)
  assert.equal(single.cost, null)
  assert.equal(single.context, 107)
  assert.equal(single.window, 100000)
  assert.equal(single.total, 107)
  assert.equal(all?.replies, 2)
  assert.equal(all?.partial, true)
  assert.equal(all?.total, 107)
  assert.equal(all?.hitRate, null)
  session.sessionManager.createBranchedSession(session.sessionManager.getLeafId()!)
  const fork = trackUsage(db, session, 'mail', 3)
  await session.prompt('PRIVATE fork')
  fork()
  assert.equal((await get('mail/3')).session?.total, 107)
  assert.equal((await get('mail/3')).reused, false)
})

test('parallel work, compaction, separate direct conversations and old records', { timeout: 12000 }, async t => {
  const { db, get } = await board(t)
  const { open } = await loopback(t)
  const [a, b] = await Promise.all([open(), open()])
  db.exec(`INSERT INTO runs VALUES('1',1,NULL),('b',1,NULL),('old',2,NULL);
    INSERT INTO mail VALUES(1,NULL,NULL),(2,1,NULL)`)
  const endA = trackUsage(db, a, 'run', '1')
  const endB = trackUsage(db, b, 'run', 'b')
  await Promise.all([a.prompt('PRIVATE A'), b.prompt('PRIVATE B')])
  const usage = { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12,
    cost: { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.2 } }
  a.sessionManager.appendCompaction('PRIVATE', null, 107, undefined, false, usage)
  endA()
  endB()
  const privateMail = trackUsage(db, a, 'mail', 1)
  a.sessionManager.appendUsage('other', 'probe', 'probe', usage, 'PRIVATE')
  privateMail()
  const related = trackUsage(db, b, 'mail', 2)
  b.sessionManager.appendUsage('other', 'probe', 'probe', { ...usage, cost: { ...usage.cost, totalFromProvider: true, total: 0 } })
  related()
  const { single, session, task } = await get('run/1')
  assert.equal(single.compactions, 1)
  assert.equal(single.total, 119)
  assert.equal(single.context, null)
  assert.equal(single.cost, 0.2)
  assert.equal(single.partialCost, true)
  assert.equal(single.estimated, true)
  assert.equal(session?.count, 1)
  assert.equal(task?.count, 3)
  assert.equal(task?.total, 238)
  assert.equal(task?.cost, 0.2)
  assert.equal(task?.hitRate, 120 / 220)
  const usageOnly = await get('mail/2')
  assert.equal(usageOnly.single.cost, 0)
  assert.equal(usageOnly.single.replies, 0)
  assert.equal((await get('mail/1')).single.cacheRead, null)
  const old = await get('run/old')
  assert.equal(old.single.elapsed, null)
  assert.equal(old.single.total, null)
  assert.equal(old.single.replies, null)
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 13)
})

test('manual SDK compaction is counted before the next reply, without retaining stale context', { timeout: 12000 }, async t => {
  const { db, get } = await board(t)
  const { open, requests } = await loopback(t)
  const session = await open()
  db.exec(`ALTER TABLE runs ADD COLUMN sessionMode TEXT;
    INSERT INTO runs VALUES('next',4,NULL,'resume')`)
  await session.prompt('PRIVATE before')
  await session.prompt('PRIVATE before again')
  const stop = trackUsage(db, session, 'run', 'next')
  await session.compact()
  const compacted = await get('run/next')
  assert.equal(compacted.reused, true)
  assert.equal(compacted.single.compactions, 1)
  assert.equal(compacted.single.context, null)
  assert.ok(requests.length > 2)
  assert.equal(compacted.single.total, (requests.length - 2) * 107)
  await session.prompt('PRIVATE after')
  stop()
  const after = await get('run/next')
  assert.equal(after.single.context, 107)
  assert.equal(after.single.total, (requests.length - 2) * 107)
})

test('a fresh database connection reads the interrupted checkpoint without advancing its clock', { timeout: 12000 }, async t => {
  const first = await board(t)
  const journal = first.db.createSession()
  first.db.exec(`INSERT INTO runs VALUES('lost',3,NULL)`)
  const { open } = await loopback(t)
  const session = await open()
  const finish = trackUsage(first.db, session, 'run', 'lost')
  await session.prompt('PRIVATE')
  const recovered = await board(t)
  assert.ok(recovered.db.applyChangeset(journal.changeset()))
  journal.close()
  finish()
  const { single } = await recovered.get('run/lost')
  assert.equal(single.interrupted, 1)
  assert.equal(single.replies, 1)
  assert.equal(single.running, 0)
  assert.equal(single.total, 107)
  assert.equal(single.partial, true)
  assert.equal((await recovered.get('run/lost')).single.elapsed, single.elapsed)
})
