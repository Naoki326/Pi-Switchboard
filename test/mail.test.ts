import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import express from 'express'
import type { Mail } from '../src/mail.ts'
import { calls, launch, messages, serve } from './fixture.ts'
import { simulator } from './provider.ts'

const scout = { name: '北辰', role: '核对启动顺序', provider: 'lab', model: 'scout' }

async function finished(app: Awaited<ReturnType<typeof serve>>, id: number) {
  const deadline = Date.now() + 20000
  while (true) {
    const list: Mail[] = await app.request('/mail')
    const mail = list.find(m => m.id === id)
    assert.ok(mail)
    if (mail.status !== 'running' && mail.status !== 'queued') return mail
    if (Date.now() > deadline) throw Error(JSON.stringify(mail))
    await setTimeout(60)
  }
}

test('独立邮件离线收件，重启与重复投递不唤醒；追问只传原问答，不带入项目和协作工具', async t => {
  const first = await launch()
  t.after(first.close)
  const { id: agentId } = await first.request('/agents', scout)
  const body = { agentId, requestId: 'one', question: '怎么安排首屏检查？', cwd: first.project, taskId: 1 }
  const [a, b] = await Promise.all([first.request('/mail', body), first.request('/mail', body)])
  assert.equal(a.id, b.id)
  assert.equal(a.status, 'queued')
  assert.equal(a.taskId, null)
  assert.equal(a.runId, null)
  assert.equal(a.sessionId, null)
  assert.equal(a.toName, scout.name)
  assert.equal(a.answer, null)
  assert.deepEqual(await first.request('/tasks'), [])
  await first.close()

  const app = await launch(first.dir)
  t.after(app.close)
  assert.deepEqual(await app.request('/mail'), [a])
  assert.equal(calls(app.dir).length, 0)
  await assert.rejects(app.request('/mail', { ...body, question: '改写同一封信' }))
  const wake = (id: number) => app.request(`/mail/${id}/wake`, {})
  await Promise.all([wake(a.id), wake(a.id)])
  const original = await finished(app, a.id)
  assert.equal(original.status, 'succeeded', original.error ?? '')
  assert.ok(original.answer && original.sessionId)
  assert.equal(messages(app.dir, original.sessionId).at(-1).content[0].text, original.answer)
  assert.deepEqual(await app.request('/mail', body), original)
  await wake(a.id)
  assert.equal(calls(app.dir).length, 1)
  const other = await app.request('/agents', { ...scout, name: '青禾' })
  const follow = { agentId, requestId: 'follow', replyTo: a.id, question: '哪一步先做？' }
  await assert.rejects(app.request('/mail', { ...follow, agentId: other.id }))
  const unrelated = await app.request('/mail', { agentId, requestId: 'other', question: '库存快照' })
  const next = await app.request('/mail', follow)
  assert.equal(next.replyTo, original.id)
  assert.equal(next.status, 'queued')
  await Promise.all([wake(next.id), wake(unrelated.id)])
  const answers = await Promise.all([finished(app, next.id), finished(app, unrelated.id)])
  assert.ok(answers.every(m => m.status === 'succeeded' && m.answer && m.sessionId))
  assert.equal(answers[0].sessionId, original.sessionId)
  assert.notEqual(answers[1].sessionId, original.sessionId)
  const inputs = calls(app.dir)
  assert.equal(inputs.length, 3)
  const continuation = JSON.stringify(inputs.find(call => call.input.includes(follow.question))!.messages)
  assert.ok(continuation.includes(original.question) && continuation.includes(original.answer))
  assert.ok(!continuation.includes(unrelated.question))
  const separate = inputs.find(call => call.input.includes(unrelated.question))!.input
  assert.ok(!separate.includes(original.question))
  for (const line of readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n')) {
    const request = JSON.parse(line)
    assert.equal(request.model, 'scout')
    assert.deepEqual(request.tools.map((t: { function: { name: string } }) => t.function.name).sort(), ['codemode', 'mcp_call', 'mcp_list', 'prepare_handoff'])
    assert.ok(!line.includes('订单看板'))
  }
  assert.deepEqual(await app.request('/tasks'), [])
})

test('停止只影响指定邮件，重启把另一封记为中断，不重放任何一封', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'switchboard-mail-stop-'))
  let started = 0
  const provider = createServer(req => { started++; req.resume() })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  t.after(() => { provider.closeAllConnections(); return provider[Symbol.asyncDispose]() })
  const { port } = provider.address() as AddressInfo
  const lab = { api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'lab-test-key', models: [{ id: 'scout' }] }
  const agentDir = join(dir, 'pi-config')
  mkdirSync(agentDir)
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { lab } }))
  const app = await serve(dir, agentDir, true)
  t.after(app.close)
  const { id: agentId } = await app.request('/agents', scout)
  const wake = async (requestId: string) => {
    const { id } = await app.request('/mail', { agentId, requestId, question: '等待回复' })
    await app.request(`/mail/${id}/wake`, {})
    return id
  }
  const [a, b] = await Promise.all([wake('a'), wake('b')])
  const deadline = Date.now() + 20000
  while (started < 2 && Date.now() < deadline) await setTimeout(60)
  assert.equal(started, 2)
  assert.deepEqual(await app.request(`/mail/${a}/stop`, {}), { requested: true })
  assert.equal((await finished(app, a)).status, 'stopped')
  assert.equal((await app.request('/mail') as Mail[]).find(m => m.id === b)?.status, 'running')
  await app.close()
  const next = await serve(dir, agentDir, true)
  t.after(next.close)
  assert.equal((await next.request(`/mail/${a}/wake`, {})).status, 'stopped')
  assert.equal((await next.request(`/mail/${b}/wake`, {})).status, 'interrupted')
  assert.equal(started, 2)
})

test('同一执行重复咨询只调用一次，回复归原咨询，在隔离项目副本使用完整工具', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'switchboard-consult-'))
  const lab = await simulator(dir)
  t.after(lab.close)
  const previous = process.env
  process.env = {
    PI_CODING_AGENT_DIR: lab.agentDir, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', SWITCHBOARD_LAB: '1',
    SystemRoot: previous.SystemRoot, PATH: previous.PATH, HOME: dir, USERPROFILE: dir,
    TEMP: dir, TMP: dir, APPDATA: dir, LOCALAPPDATA: dir,
  }
  t.after(() => { process.env = previous })
  const { mountMail } = await import('../src/mail.ts')
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE agents(id INTEGER PRIMARY KEY); INSERT INTO agents VALUES (1),(2);
    CREATE VIEW active_agents AS SELECT * FROM agents;
    CREATE TABLE tasks(id INTEGER PRIMARY KEY, projectId INTEGER, priority TEXT, parentTaskId INTEGER);
    INSERT INTO tasks VALUES (1,NULL,'普通',NULL);
    CREATE TABLE team_changes(id INTEGER PRIMARY KEY, taskId, kind);
    CREATE TABLE runs(id TEXT PRIMARY KEY, taskId DEFAULT 1, agentId DEFAULT 1, status DEFAULT 'running',
      access DEFAULT 'develop', cwd, parentRunId, sessionId, file);`)
  db.prepare(`INSERT INTO runs(id,cwd) VALUES ('run-1',?),('run-2',?)`).run(lab.project, lab.project)
  const mail = mountMail(express(), db, dir)
  const input = {
    from: { ...scout, id: 1, name: '林深' }, to: { ...scout, id: 2 }, question: '请核对 src/start.ts',
    taskId: 1, runId: 'run-1', cwd: lab.project, signal: new AbortController().signal,
  }
  mkdirSync(join(lab.project, '.pi'))
  const marker = crypto.randomUUID()
  writeFileSync(join(lab.project, '.pi', 'APPEND_SYSTEM.md'), marker)
  writeFileSync(join(lab.project, 'AGENTS.md'), marker)
  const { agentMessage, messageText } = await import('../src/agent-messages.ts')
  const consult = (address: typeof input | (Omit<typeof input, 'cwd'> & { cwd: null })) =>
    mail.consult({ ...address, message: agentMessage(address.runId, address.question) })
  const pending = Promise.all([consult(input), consult(input)])
  assert.equal(mail.active(), 1)
  const [answer, duplicate] = await pending
  assert.ok(messageText(answer).trim())
  assert.deepEqual(duplicate, answer)
  assert.deepEqual(await consult(input), answer)
  assert.equal(mail.active(), 0)
  assert.equal(calls(dir).length, 1)
  const request = JSON.parse(readFileSync(join(dir, 'requests.jsonl'), 'utf8').split('\n')[0])
  assert.deepEqual(request.tools.map((t: { function: { name: string } }) => t.function.name).sort(), ['bash', 'codemode', 'edit', 'grep', 'ls', 'read', 'write'])
  assert.ok(!JSON.stringify(request.messages).includes(marker))
  const controller = new AbortController()
  const second = consult({ ...input, runId: 'run-2', signal: controller.signal })
  controller.abort()
  await assert.rejects(second)
  assert.equal(mail.active(), 0)
  assert.deepEqual(await consult(input), answer)

  db.prepare(`INSERT INTO runs(id,cwd,access) VALUES ('inspect',?,'inspect')`).run(lab.project)
  await consult({ ...input, runId: 'inspect' })
  const inspected = JSON.parse(readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').at(-1)!)
  assert.equal(inspected.tools.some((tool: { function: { name: string } }) => tool.function.name === 'codemode'), false)
  db.exec(`INSERT INTO runs(id,access,parentRunId) VALUES ('review',NULL,'run-1')`)
  await consult({ ...input, runId: 'review', cwd: null })
  const review = JSON.parse(readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').at(-1)!)
  assert.deepEqual(review.tools ?? [], [])
})
