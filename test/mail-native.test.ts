import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Mail } from '../src/mail.ts'
import { calls, launch, serve, sessionFile, temporaryRoot } from './fixture.ts'
import { simulator } from './provider.ts'
import { poll } from './workbench-fixture.ts'

type App = Awaited<ReturnType<typeof serve>>
const recipient = { name: '小周', role: '咨询', provider: 'lab', model: 'scout' }

async function finished(app: App, id: number) {
  return poll(async () => (await app.request('/mail') as Mail[]).find(m => m.id === id && !['queued', 'running'].includes(m.status)))
}

async function ask(app: App, agentId: number, question: string, replyTo?: number) {
  const { id } = await app.request('/mail', { agentId, requestId: crypto.randomUUID(), question, replyTo })
  await app.request(`/mail/${id}/wake`, {})
  return finished(app, id)
}

const GiB = 2 ** 30

function localBoxes({ cores = 4, total = 8 * GiB, available = GiB } = {}) {
  const preload = `
  import child from 'node:child_process'
  import os from 'node:os'
  import { existsSync, writeFileSync } from 'node:fs'
  import { syncBuiltinESMExports } from 'node:module'
  if (!process.send || process.env.SWITCHBOARD_LAB !== '1') throw Error('仅用于合成工作台')
  os.availableParallelism = () => ${cores}
  os.totalmem = () => ${total}
  process.availableMemory = () => ${available}
  const fork = child.fork
  let launches = 0
  child.fork = (url, args, options) => {
    if (url instanceof URL && url.pathname.endsWith('/pi-keeper.ts')) {
      const dir = process.env.SWITCHBOARD_DIR
      options.env.TMPDIR = dir
      writeFileSync(dir + '/keeper-count', String(++launches))
      if (launches === 2 && existsSync(dir + '/fail-spare')) {
        writeFileSync(dir + '/failed-spare', '')
        options.execPath = dir + '/missing-node'
      }
    }
    return fork(url, args, options)
  }
  syncBuiltinESMExports()
`
  return new URL('data:text/javascript,' + encodeURIComponent(preload))
}

const withSpare = localBoxes()

function boxes(dir: string) {
  return readdirSync(dir).filter(name => name.startsWith('sb-pi-')).map(name => join(dir, name))
}

function spare(t: TestContext, dir: string) {
  return t.waitFor(() => {
    const unused = boxes(dir)
    assert.equal(unused.length, 1)
    const file = join(unused[0], 'home/session.jsonl')
    const line = readFileSync(file, 'utf8')
    assert.ok(line.endsWith('\n'))
    return { box: unused[0], file, header: JSON.parse(line) }
  })
}

test('新私信只领取一次本工作台的新空会话，闲置后不补箱', { skip: !['darwin', 'linux'].includes(process.platform), timeout: 12000 }, async t => {
  const app = await launch(undefined, { preload: withSpare })
  t.after(app.close)
  const { id } = await app.request('/agents', recipient)
  assert.deepEqual(boxes(app.dir), [])
  const first = await ask(app, id, '第一封')
  assert.equal(first.status, 'succeeded', first.error ?? undefined)
  const { box, header } = await spare(t, app.dir)
  assert.equal(header.type, 'session')
  assert.notEqual(header.id, first.sessionId)
  assert.deepEqual(readdirSync(join(box, 'work')), [])
  assert.equal(readdirSync(join(app.dir, 'sessions')).length, 1)
  const second = await ask(app, id, '另一个话题')
  assert.equal(second.status, 'succeeded', second.error ?? undefined)
  assert.equal(second.sessionId, header.id)
  assert.ok(!existsSync(box))
  const saved = readFileSync(sessionFile(app.dir, header.id), 'utf8')
  assert.match(saved, /另一个话题/)
  assert.doesNotMatch(saved, /第一封/)
  assert.ok(boxes(app.dir).length <= 3)
  await poll(async () => boxes(app.dir).length === 0)
  assert.equal(calls(app.dir).length, 2)
})

test('领取后同步凭据命令卡住，空箱独立过期，迟到的凭据不能补投', { skip: !['darwin', 'linux'].includes(process.platform), timeout: 14000 }, async t => {
  const app = await launch(undefined, { preload: withSpare })
  t.after(app.close)
  const { id } = await app.request('/agents', recipient)
  assert.equal((await ask(app, id, '首封')).status, 'succeeded')
  const { box, header: { id: session } } = await spare(t, app.dir)
  const path = join(app.dir, 'pi-config/models.json')
  const config = JSON.parse(readFileSync(path, 'utf8'))
  config.providers.lab.apiKey = '!touch "$HOME/pending"; /bin/sleep 3; echo lab-test-key'
  writeFileSync(path, JSON.stringify(config))
  const blocked = ask(app, id, '验证迟到')
  await poll(async () => existsSync(join(app.dir, 'pending')))
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const writer = db.prepare(`SELECT receipt FROM session_handoffs WHERE kind='mail' AND sessionId=?`)
  assert.equal(writer.get(session)?.receipt, null)
  await delay(2100)
  const removed = !existsSync(box)
  const result = await blocked
  assert.ok(removed, '宿主仍卡在凭据核验时，应独立回收备用箱')
  assert.equal(result.status, 'failed')
  assert.equal(result.sessionId, session)
  assert.equal(writer.get(session)?.receipt, null)
  assert.equal(calls(app.dir).length, 1)
  assert.deepEqual(boxes(app.dir), [])
})

test('已绑定的长回信不受未领取空箱到期影响', { skip: !['darwin', 'linux'].includes(process.platform), timeout: 12000 }, async t => {
  let count = 0
  const app = await launch(undefined, { preload: withSpare, async beforeReply() {
    if (++count === 2) await delay(2000)
  } })
  t.after(app.close)
  const { id } = await app.request('/agents', recipient)
  assert.equal((await ask(app, id, '首封')).status, 'succeeded')
  const { header } = await spare(t, app.dir)
  const second = await ask(app, id, '长回信')
  assert.equal(second.sessionId, header.id)
  assert.equal(second.status, 'succeeded', second.error ?? undefined)
  assert.equal(count, 2)
  assert.deepEqual(boxes(app.dir), [])
})

test('未领取箱的守护无法启动，不中断当前回信或下一次冷启动', { skip: !['darwin', 'linux'].includes(process.platform), timeout: 12000 }, async t => {
  const app = await launch(undefined, { preload: withSpare })
  t.after(app.close)
  const { id } = await app.request('/agents', recipient)
  writeFileSync(join(app.dir, 'fail-spare'), '')
  const first = await ask(app, id, '第一封')
  assert.ok(existsSync(join(app.dir, 'failed-spare')))
  assert.equal(first.status, 'succeeded', first.error ?? undefined)
  const next = await ask(app, id, '第二封')
  assert.equal(next.status, 'succeeded', next.error ?? undefined)
  assert.notEqual(next.sessionId, first.sessionId)
  assert.equal(calls(app.dir).length, 2)
  assert.deepEqual(boxes(app.dir), [])
})

test('备用箱文件被换成同号的其他会话头，拒绝绑定且不补投', { skip: !['darwin', 'linux'].includes(process.platform), timeout: 12000 }, async t => {
  const app = await launch(undefined, { preload: withSpare })
  t.after(app.close)
  const { id } = await app.request('/agents', recipient)
  assert.equal((await ask(app, id, '首封')).status, 'succeeded')
  const { file, header } = await spare(t, app.dir)
  writeFileSync(file, JSON.stringify({ ...header, timestamp: '2001-01-01T00:00:00.000Z' }) + '\n')
  const next = await ask(app, id, '另一个话题')
  assert.equal(next.sessionId, header.id)
  assert.equal(next.status, 'failed')
  assert.equal(calls(app.dir).length, 1)
  assert.deepEqual(boxes(app.dir), [])
})

for (const [limit, resources] of [
  ['可用核心不足四个', { cores: 3 }],
  ['总内存不足 8 GiB', { total: 8 * GiB - 1 }],
  ['可用内存不足 1 GiB', { available: GiB - 1 }],
] as const) {
  test(`${limit}，两封新私信各冷开一次，不启动备用箱`, { skip: !['darwin', 'linux'].includes(process.platform), timeout: 12000 }, async t => {
    const app = await launch(undefined, { preload: localBoxes(resources) })
    t.after(app.close)
    const { id } = await app.request('/agents', recipient)
    const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
    t.after(() => db.close())
    const receipt = db.prepare(`SELECT m.sessionLeaf,h.file,h.receipt FROM mail m JOIN session_handoffs h
      ON h.kind='mail' AND h.owner=CAST(m.id AS TEXT) AND h.sessionId=m.sessionId AND h.file=m.sessionFile
      WHERE m.id=? AND h.receipt IS NOT NULL`)
    const sessions = new Set<string>()
    const owners: string[] = []
    for (const question of ['第一封', '第二封']) {
      const mail = await ask(app, id, question)
      assert.equal(mail.status, 'succeeded', mail.error ?? undefined)
      assert.ok(mail.sessionId)
      sessions.add(mail.sessionId)
      owners.push(String(mail.id))
      assert.equal(Number(readFileSync(join(app.dir, 'keeper-count'), 'utf8')), owners.length)
      assert.deepEqual(boxes(app.dir), [])
      const saved = receipt.get(mail.id)
      assert.ok(saved)
      const file = sessionFile(app.dir, mail.sessionId)
      assert.equal(saved.file, file)
      const [header, ...entries] = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      assert.equal(header.id, mail.sessionId)
      assert.equal(saved.receipt, createHash('sha256').update(JSON.stringify(entries)).digest('hex'))
      const leaf = entries.at(-1)
      assert.deepEqual([leaf.id, leaf.customType, leaf.data], [saved.sessionLeaf, 'switchboard.mail', mail.id])
    }
    assert.equal(sessions.size, 2)
    const attempts = db.prepare('SELECT kind,owner,state FROM outbound_attempts ORDER BY owner').all()
    assert.deepEqual(attempts.map(row => [row.kind, row.owner, row.state]), owners.map(owner => ['mail', owner, 'finished']))
    assert.equal(readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n').length, 2)
    assert.deepEqual(calls(app.dir).map(c => c.input), ['本次问题：第一封', '本次问题：第二封'])
  })
}

test('私信同号重取不重投，原生会话交回的叶与受管出口都属于这封信', { timeout: 25000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { id: agentId } = await app.request('/agents', recipient)
  const input = { agentId, requestId: crypto.randomUUID(), question: '/skill:review 这只是报价原文' }
  const { id } = await app.request('/mail', input)
  await app.request(`/mail/${id}/wake`, {})
  const mail = await finished(app, id)
  assert.equal(mail.status, 'succeeded', mail.error ?? undefined)
  assert.deepEqual(await app.request('/mail', input), mail)
  await app.request(`/mail/${id}/wake`, {})
  await assert.rejects(app.request('/mail', { ...input, question: '另一份报价' }), /另一封邮件/)
  assert.deepEqual(calls(app.dir).map(c => c.input), ['本次问题：/skill:review 这只是报价原文'])
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const receipt = db.prepare(`SELECT m.sessionLeaf FROM mail m JOIN session_handoffs h
    ON h.kind='mail' AND h.owner=CAST(m.id AS TEXT) AND h.sessionId=m.sessionId
    WHERE m.id=? AND h.receipt IS NOT NULL`).get(id)
  assert.ok(receipt, '成功回信没有原生写者回收凭据')
  const leaf = JSON.parse(readFileSync(sessionFile(app.dir, mail.sessionId!), 'utf8').trim().split('\n').at(-1)!)
  assert.deepEqual([leaf.id, leaf.customType, leaf.data], [receipt.sessionLeaf, 'switchboard.mail', id])
  const attempts = db.prepare('SELECT kind,owner,state FROM outbound_attempts').all()
  assert.deepEqual(attempts.map(row => [row.kind, row.owner, row.state]), [['mail', String(id), 'finished']])
})

test('私信按需读取启用的单文件，不预置正文，也不把扫描和手动技能列为可读', { timeout: 25000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { id } = await app.request('/agents', recipient)
  let view = await app.request('/capabilities')
  assert.equal(view.settings.thinking, 'auto')
  for (const [source, markdown, enabled] of [
    ['文件', '---\nname: verify\ndescription: 查验报价\n---\n核实币种和有效期', true],
    ['本机 Pi', '---\nname: scanned\ndescription: 扫描摘要\n---\n扫描原文', true],
    ['工作台', '---\nname: manual\ndescription: 手动摘要\ndisable-model-invocation: true\n---\n手动原文', false],
  ]) {
    view = await app.request('/capabilities', { section: 'skills', action: 'add', revision: view.revision, source, markdown, enabled })
  }
  const mail = await ask(app, id, '调用技能测试')
  assert.equal(mail.status, 'succeeded', mail.error ?? undefined)
  assert.match(mail.answer!, /核实币种和有效期/)
  const wire = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n')
  assert.equal(wire.length, 2)
  assert.match(wire[0], /查验报价/)
  assert.doesNotMatch(wire[0], /核实币种和有效期/)
  assert.doesNotMatch(wire.join(''), /扫描摘要|扫描原文|手动摘要|手动原文/)
  const result = JSON.parse(wire[1]).messages.at(-1)
  assert.equal(result.role, 'tool')
  assert.match(result.content, /核实币种和有效期/)
})

test('单文件同名同版本换正文，追问重建会话并读取新修订', { timeout: 25000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { id } = await app.request('/agents', recipient)
  const save = async (action: string, body: string) => app.request('/capabilities', {
    revision: (await app.request('/capabilities')).revision, section: 'skills', action, name: 'verify', enabled: true,
    markdown: `---\nname: verify\ndescription: 核价\nversion: 1\n---\n${body}`,
  })
  await save('add', '核对币种')
  const first = await ask(app, id, '调用技能测试')
  assert.match(first.answer!, /核对币种/)
  await save('edit', '核对税率')
  const next = await ask(app, id, '调用技能测试', first.id)
  assert.equal(next.status, 'succeeded', next.error ?? undefined)
  assert.notEqual(next.sessionId, first.sessionId)
  assert.match(next.recovery!, /方法、环境/)
  assert.match(next.answer!, /核对税率/)
})

test('重启工作台但保留同一模型来源，续写和从旧位置分叉都只含选定父链', { timeout: 30000 }, async t => {
  const dir = temporaryRoot('mail-reopen-')
  const lab = await simulator(dir)
  t.after(lab.close)
  const first = await serve(dir, lab.agentDir, true)
  t.after(first.close)
  const { id } = await first.request('/agents', recipient)
  const root = await ask(first, id, '原报价为 721')
  assert.equal(root.status, 'succeeded', root.error ?? undefined)
  await first.close()
  const next = await serve(dir, lab.agentDir, true)
  t.after(next.close)
  const a = await ask(next, id, '甲分支报价', root.id)
  assert.equal(a.status, 'succeeded', a.error ?? undefined)
  assert.equal(a.sessionMode, 'resume', a.recovery ?? undefined)
  assert.equal(a.sessionId, root.sessionId)
  const b = await ask(next, id, '乙分支报价', root.id)
  assert.equal(b.status, 'succeeded', b.error ?? undefined)
  assert.equal(b.sessionMode, 'fork', b.recovery ?? undefined)
  assert.notEqual(b.sessionId, root.sessionId)
  const wire = calls(dir)
  assert.deepEqual(wire.map(c => c.input), ['本次问题：原报价为 721', '本次问题：甲分支报价', '本次问题：乙分支报价'])
  assert.match(JSON.stringify(wire[2].messages), /原报价为 721/)
  assert.doesNotMatch(JSON.stringify(wire[2].messages), /甲分支报价/)
})

test('私信外部写入先按原号查回执，换号不重发，同号不能换用途', { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { id } = await app.request('/agents', recipient)
  type Operation = { name: string; arguments: { operationId: string; purpose?: string } }
  const ledger: Operation[] = []
  let state = 'running'
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end()
    const { method, id, params } = await json(req) as { id?: number } & (
      { method: 'initialize'; params: { protocolVersion: string } } | { method: 'tools/list'; params?: never } |
      { method: 'tools/call'; params: Operation })
    if (id === undefined) return res.writeHead(202).end()
    let result
    if (method === 'initialize') result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'local', version: '1' } }
    if (method === 'tools/list') result = { tools: ['publish', 'operation_status'].map(name => ({
      name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: name === 'operation_status' },
    })) }
    if (method === 'tools/call') {
      ledger.push(params)
      result = params.name === 'publish' && state === 'running' ? { content: [{ type: 'text', text: '已受理' }] }
        : { content: [], structuredContent: { operationId: params.arguments.operationId, state } }
    }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  writeFileSync(join(app.dir, 'mcp.json'), JSON.stringify({ mcpServers: { fixture: {
    url: `http://127.0.0.1:${address.port}/service`, readOnly: ['operation_status'],
  } } }))
  const held = await ask(app, id, '换号导出报价')
  assert.equal(held.status, 'failed')
  assert.match(held.error!, /仍在运行.*待核对/)
  const original = ledger[0]
  assert.equal(original.name, 'publish')
  assert.ok(original.arguments.operationId)
  const before = ledger.length
  state = 'completed'
  const continued = await app.request(`/mail/${held.id}/continue`, {})
  const recovered = await finished(app, continued.id)
  assert.equal(recovered.status, 'succeeded', recovered.error ?? undefined)
  assert.match(recovered.answer!, /已核实完成/)
  assert.ok(ledger.length > before)
  for (const call of ledger.slice(1)) {
    assert.equal(call.name, 'operation_status')
    assert.equal(call.arguments.operationId, original.arguments.operationId)
  }
  const offset = ledger.length
  const conflict = await ask(app, id, '同号异用途演练')
  assert.equal(conflict.status, 'failed')
  assert.match(conflict.error!, /输入.*待核对/)
  assert.deepEqual(ledger.slice(offset), [{ name: 'publish', arguments: { operationId: 'shared', purpose: '审阅' } }])
})
