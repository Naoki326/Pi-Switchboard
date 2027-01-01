import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { sessionPreferences, type Capabilities } from '../src/capabilities.ts'
import { calls, launch, prepare, waitRun } from './fixture.ts'

const path = '/capabilities'
const markdown = '---\nname: verify\ndescription: 核对验收要求\n---\n技能正文：逐条核对证据。'

test('能力设置重启保留，新工作和私信都接收通用指令并按需读取技能，不改旧成员', async t => {
  const first = await launch()
  t.after(first.close)
  const originalModel = 'reason'
  const { agentId } = await prepare(first, first.project, originalModel)
  const initial: Capabilities = await first.request(path)
  const instructions = '优先提供可复现的依据。'
  const defaultModel = { provider: 'lab', model: 'lead' }
  const settings = { defaultModel, instructions, thinking: 'high', retry: true, compaction: true }
  const config = await first.request(path, { section: 'settings', revision: initial.revision, settings })
  await assert.rejects(first.request(path, { section: 'settings', revision: initial.revision, settings: initial.settings }), /刷新/)
  const add = { revision: config.revision, section: 'skills', action: 'add', enabled: true }
  await assert.rejects(first.request(path, { ...add, markdown: '不完整的技能' }), /description/)
  const saved = await first.request(path, { ...add, markdown })
  assert.deepEqual(calls(first.dir), [])
  await first.close()
  const app = await launch(first.dir)
  t.after(app.close)
  assert.deepEqual(await app.request(path), saved)
  assert.deepEqual((await app.request('/models?defaults=1')).defaultModel, defaultModel)
  assert.equal((await app.request('/desk')).agents[0].model, originalModel)
  const session = sessionPreferences(app.dir)
  assert.equal(session.settingsManager.getDefaultThinkingLevel(), 'high')
  assert.equal(session.settingsManager.getRetryEnabled(), true)
  assert.equal(session.settingsManager.getCompactionEnabled(), true)
  const { id } = await app.request('/tasks', { goal: '调用技能测试' })
  const start = () => app.request(`/tasks/${id}/runs`, { agentId, requestId: crypto.randomUUID() })
  const run = await start()
  assert.match((await waitRun(app, run.id, r => r.status === 'succeeded')).output, /逐条核对证据/)
  const letter = await app.request('/mail', { agentId, requestId: 'mail', question: '调用技能测试' })
  await app.request(`/mail/${letter.id}/wake`, {})
  const deadline = Date.now() + 15000
  let mail
  do {
    ;[mail] = await app.request('/mail')
    if (mail.status !== 'running') break
    await setTimeout(50)
  } while (Date.now() < deadline)
  assert.match(mail.answer, /逐条核对证据/)
  const requests = calls(app.dir)
  assert.equal(requests.length, 2)
  const wire = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(wire.map(r => r.reasoning_effort), ['high', 'high', 'high', 'high'])
  for (const { messages, model } of requests) {
    assert.equal(model, originalModel)
    assert.ok(JSON.stringify(messages).includes(instructions))
    assert.doesNotMatch(JSON.stringify(messages), /逐条核对证据/)
  }
  const disabled = await app.request(path, { revision: saved.revision, section: 'skills', name: 'verify', action: 'edit', enabled: false })
  assert.equal(session.tools.length, 1)
  assert.deepEqual(sessionPreferences(app.dir).tools, [])
  const next = await start()
  assert.equal((await waitRun(app, next.id, r => r.status === 'succeeded')).output, '未加载技能')
  const removed = await app.request(path, { revision: disabled.revision, section: 'skills', name: 'verify', action: 'remove' })
  assert.deepEqual(removed.skills, [])
})

test('MCP 配置不回传凭据，启停保留原连接及未知字段，错误输入不能损坏原文件', async t => {
  const app = await launch()
  t.after(app.close)
  const secret = crypto.randomUUID()
  const existing = { command: process.execPath, args: [secret], env: { TOKEN: secret }, timeout: 42 }
  const file = join(app.dir, 'mcp.json')
  writeFileSync(file, JSON.stringify({ extra: 1, mcpServers: { local: existing } }))
  const read = () => JSON.parse(readFileSync(file, 'utf8'))
  const initial = await app.request(path)
  assert.ok(!JSON.stringify(initial).includes(secret))
  const change = { revision: initial.revision, section: 'mcp', name: 'local', action: 'edit', enabled: false }
  await assert.rejects(app.request(path, { ...change, connection: { url: 'not a url' } }))
  assert.deepEqual(read().mcpServers.local, existing)
  const result = await app.request(path, change)
  assert.ok(!JSON.stringify(result).includes(secret))
  assert.deepEqual(read(), { extra: 1, mcpServers: { local: { ...existing, enabled: false } } })
  const add = { section: 'mcp', action: 'add', enabled: true, name: 'docs', readOnly: ['lookup'],
    connection: { url: `https://example.invalid/${secret}`, headers: { Authorization: secret } } }
  const updated = await app.request(path, { ...add, revision: result.revision })
  assert.ok(!JSON.stringify(updated).includes(secret))
  assert.deepEqual(updated.services[1], { name: 'docs', transport: 'http', enabled: true, readOnly: ['lookup'] })
  await assert.rejects(app.request(path, { ...add, revision: updated.revision }), /同名/)
  await app.request(path, { revision: updated.revision, section: 'mcp', name: 'docs', action: 'remove' })
  assert.deepEqual(Object.keys(read().mcpServers), ['local'])
  assert.deepEqual(calls(app.dir), [])
})
