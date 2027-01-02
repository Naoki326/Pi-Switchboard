import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import type { Mail } from '../src/mail.ts'

const isolated = { skip: !['darwin', 'linux', 'win32'].includes(process.platform), timeout: 15000 }
async function lab(t: TestContext, plugin?: string, code?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-business-'))
  const db = new DatabaseSync(join(dir, 'case.sqlite'))
  const env = process.env
  process.env = { HOME: dir, PI_CODING_AGENT_DIR: dir, SWITCHBOARD_LAB: '1' }
  const requests: string[] = []
  const server = createServer(async (req, res) => {
    requests.push(JSON.stringify(await json(req)))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (plugin && requests.length === 1) {
      const call = { index: 0, id: 'order-1', type: 'function', function: { name: plugin, arguments: JSON.stringify({ code }) } }
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] } }] }) + '\n\n')
      return res.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n')
    }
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
    CREATE TABLE run_resources(runId,resourceId,revision);
    CREATE TABLE runs(id TEXT PRIMARY KEY, sessionId, file, status DEFAULT 'running', taskId DEFAULT 3,
      agentId DEFAULT 7, sessionLeaf, sessionFrom, retryOf, contextLost, ownerChangeId, promptDeliveryState,
      sourceRunId, access, cwd, parentRunId, resumedFrom, assignment, transferId, role, provider DEFAULT 'lab',
      model DEFAULT 'selected', choice, recovery);
    CREATE TABLE mail(id INTEGER PRIMARY KEY, agentId DEFAULT 7, taskId, runId, fromId, replyTo, question,
      status DEFAULT 'running', sessionId, provider DEFAULT 'lab', model DEFAULT 'selected', role, choice, codexFast DEFAULT 0);
    INSERT INTO mail(id,question) VALUES(1,'/skill:quote 核对报价')`)
  installMailSessions(db)
  const mail = db.prepare('SELECT * FROM mail WHERE id=1').get() as unknown as Mail
  const input = { db, dir, cwd: dir, owner: { kind: 'mail' as const, id: 1 }, scope: { kind: 'mail' as const, id: 1 },
    signal: t.signal, check: () => t.signal.throwIfAborted(), provider: 'lab', model: 'selected', systemPrompt: '核对当前话题' }
  return { preparePiBusiness, openMailSession, input, mail, db, dir, requests, provider }
}

test('派发前阻断非回环代理，不绕过配置直连，也不把地址或凭据写入错误', isolated, async t => {
  const { preparePiBusiness, input, dir, requests } = await lab(t)
  const url = 'http://local:proxy-secret@192.0.2.1:8080'
  const blocked = async () => {
    await assert.rejects(preparePiBusiness(input), (error: Error) => {
      assert.match(error.message, /非回环代理/)
      assert.doesNotMatch(error.message, /proxy-secret|192\.0\.2\.1/)
      return true
    })
    assert.deepEqual(requests, [])
  }
  for (const key of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy']) {
    process.env[key] = url
    await blocked()
    delete process.env[key]
  }
  writeFileSync(join(dir, 'network.json'), JSON.stringify({ mode: 'custom', url, noProxy: '127.0.0.1' }))
  await blocked()
})

test('显式自包含单文件按来源及全文修订调用，缺包和同名改版不能冒用旧修订', isolated, async t => {
  const { preparePiBusiness, openMailSession, input, mail, db, dir, requests } = await lab(t)
  const markdown = '---\nname: quote\ndescription: 明确币种\n---\n本次请标注报价币种。'
  const save = (content: string) => writeFileSync(join(dir, 'capabilities.json'), JSON.stringify({
    skills: [{ source: '工作台', enabled: true, markdown: content }],
  }))
  save(markdown)
  const method = { kind: 'single-file' as const, name: 'quote', source: '工作台' as const,
    revision: createHash('sha256').update(markdown).digest('hex') }
  await assert.rejects(preparePiBusiness(input), /未核实完整方法包/)
  await assert.rejects(preparePiBusiness({ ...input, method: { ...method, source: '文件' } }), /来源或修订/)
  const business = await preparePiBusiness({ ...input, method })
  try {
    assert.notEqual(business.pin.method, 'none')
    const opened = openMailSession(db, dir, dir, mail, [], business.pin)
    const { restored } = await business.run(opened, [], async pi => {
      await pi.append('switchboard.mail.begin', mail.id)
      await pi.prompt({ text: '核对报价', skill: method.name })
      await pi.append('switchboard.mail', mail.id)
    })
    assert.equal(requests.length, 1)
    assert.match(requests[0], /本次请标注报价币种。/)
    assert.match(requests[0], /核对报价/)
    const changed = markdown + '新要求'
    save(changed)
    await assert.rejects(preparePiBusiness({ ...input, method }), /来源或修订/)
    db.prepare(`UPDATE mail SET status='succeeded',sessionLeaf=? WHERE id=1`).run(restored.getLeafId())
    db.exec(`INSERT INTO mail(id,replyTo,question) VALUES(2,1,'继续')`)
    const find = (id: number) => db.prepare('SELECT * FROM mail WHERE id=?').get(id) as unknown as Mail
    const next = await preparePiBusiness({ ...input, owner: { kind: 'mail', id: 2 },
      method: { ...method, revision: createHash('sha256').update(changed).digest('hex') } })
    try {
      assert.notEqual(next.pin.method, business.pin.method)
      const branch = openMailSession(db, dir, dir, find(2), [find(1)], next.pin)
      assert.equal(branch.inherited, undefined)
      assert.equal(branch.manager.getBranch().length, 0)
      assert.match(String(db.prepare('SELECT recovery FROM mail WHERE id=2').get()!.recovery), /方法、环境/)
    } finally { await next.close() }
  } finally { await business.close() }
})

test('自动读取和实际工具使用同一份筛选，领取后改配置不能偷换工具', isolated, async t => {
  const { preparePiBusiness, openMailSession, input, mail, db, dir, requests } = await lab(t)
  const file = join(dir, 'capabilities.json')
  writeFileSync(file, JSON.stringify({ disabled: ['read'] }))
  const business = await preparePiBusiness({ ...input, options: { flags: { 'tools:ls': false } } })
  try {
    assert.equal(business.enabled('read'), false)
    assert.equal(business.enabled('ls'), false)
    assert.equal(business.enabled('check_artifact_view'), false)
    assert.equal(business.enabled('grep'), true)
    const opened = openMailSession(db, dir, dir, mail, [], business.pin)
    writeFileSync(file, '{}')
    assert.equal(business.enabled('read'), false)
    await assert.rejects(business.run(opened, [], async pi => pi.prompt({ text: mail.question })), /工具或能力配置已变更/)
    assert.equal(requests.length, 0)
  } finally { await business.close() }
})

test('普通话题选中 Codemode，原生脚本仅能调用本次副本工具，不能调用模型', isolated, async t => {
  const code = `return [typeof models, ALL_TOOLS.map(t => t.name), await tools.read({path:'quote'})]`
  const { preparePiBusiness, openMailSession, input, mail, db, dir, requests } = await lab(t, 'codemode', code)
  const { openWorkspace } = await import('../src/development.ts')
  const { piTools, piWorkspaceTools } = await import('../src/pi-tools.ts')
  const project = join(dir, 'project')
  const board = join(dir, 'board')
  mkdirSync(project)
  mkdirSync(board)
  writeFileSync(join(project, 'quote'), 'original')
  const business = await preparePiBusiness({ ...input, plugins: true,
    options: { flags: { 'tools:codemode': true, 'tools:ls': false } } })
  const workspace = await openWorkspace(board, crypto.randomUUID(), project)
  try {
    await workspace.write('quote', '42')
    const tools = piTools(piWorkspaceTools(project, workspace, business.model).filter(t => ['read','ls'].includes(t.name)))
    const opened = openMailSession(db, dir, dir, mail, [], business.pin)
    await business.run(opened, tools, async pi => {
      await pi.append('switchboard.mail.begin', mail.id)
      await pi.prompt({ text: mail.question })
      await pi.append('switchboard.mail', mail.id)
    })
    assert.deepEqual(JSON.parse(requests[0]).tools.map((tool: { function: { name: string } }) => tool.function.name).sort(), ['codemode', 'read'])
    assert.equal(requests.length, 2)
    assert.match(JSON.parse(requests[1]).messages.at(-1).content, /\["undefined",\["read"\],"42"\]/)
    assert.equal(readFileSync(join(project, 'quote'), 'utf8'), 'original')
  } finally {
    await business.close()
    await workspace.close()
  }
})

test('回顾、禁用预设和全局停用不会向模型声明 Codemode', isolated, async t => {
  const { preparePiBusiness, openMailSession, input, db, dir, requests } = await lab(t)
  db.exec(`INSERT INTO mail(id,question) VALUES(2,'预设停用'),(3,'全局停用')`)
  for (const id of [1, 2, 3]) {
    if (id === 3) writeFileSync(join(dir, 'capabilities.json'), JSON.stringify({ disabled: ['codemode'] }))
    const mail = db.prepare('SELECT * FROM mail WHERE id=?').get(id) as unknown as Mail
    const business = await preparePiBusiness({ ...input, owner: { kind: 'mail', id }, scope: { kind: 'mail', id },
      structured: id === 1, plugins: id !== 1, options: { flags: { 'tools:codemode': id !== 2 } } })
    try {
      assert.equal(business.enabled('codemode'), false)
      const opened = openMailSession(db, dir, dir, mail, [], business.pin)
      await business.run(opened, [], async pi => {
        await pi.append('switchboard.mail.begin', id)
        await pi.prompt({ text: mail.question })
        await pi.append('switchboard.mail', id)
      })
      assert.equal(requests.length, id)
      assert.deepEqual(JSON.parse(requests.at(-1)!).tools ?? [], [])
    } finally { await business.close() }
  }
})

test('实际 Pi 清单按 enabled 过滤副本工具，重名工具在投递前指出名称', isolated, async t => {
  const { preparePiBusiness, openMailSession, input, mail, db, dir, requests } = await lab(t)
  const { openWorkspace } = await import('../src/development.ts')
  const { piTools, piWorkspaceTools } = await import('../src/pi-tools.ts')
  const project = join(dir, 'project')
  mkdirSync(project)
  writeFileSync(join(project, 'price.txt'), '42')
  const board = join(dir, 'board')
  mkdirSync(board)
  const options = { flags: { 'tools:read': false } }
  const business = await preparePiBusiness({ ...input, options })
  const workspace = await openWorkspace(board, crypto.randomUUID(), project)
  try {
    const tools = piTools(piWorkspaceTools(project, workspace, business.model).filter(t => t.name === 'ls' || t.name === 'read'))
    const opened = openMailSession(db, dir, dir, mail, [], business.pin)
    const duplicate = await preparePiBusiness({ ...input, options })
    try {
      await assert.rejects(duplicate.run(opened, [...tools, ...tools], async pi => pi.prompt({ text: mail.question })), /重名.*ls/)
      assert.equal(requests.length, 0)
    } finally { await duplicate.close() }
    await business.run(opened, tools, async pi => {
      await pi.append('switchboard.mail.begin', mail.id)
      await pi.prompt({ text: mail.question })
      await pi.append('switchboard.mail', mail.id)
    })
    const names = JSON.parse(requests[0]).tools.map((tool: { function: { name: string } }) => tool.function.name)
    assert.deepEqual(names, ['ls'])
    assert.deepEqual(tools.map(t => t.name).filter(business.enabled), names)
  } finally {
    await business.close()
    await workspace.close()
  }
})

test('同名工具服务换源或变更只读声明不兼容，认证头和查询令牌不参与指纹', isolated, async t => {
  const { preparePiBusiness, input, dir, provider } = await lab(t)
  async function pin(origin: string, token: string, readOnly: string[]) {
    const service = { url: origin + '/mcp?token=' + token, headers: { Authorization: 'Bearer ' + token }, readOnly }
    writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { quote: service } }))
    const business = await preparePiBusiness(input)
    try { return business.pin } finally { await business.close() }
  }
  const origin = new URL(provider.baseUrl).origin
  const first = await pin(origin, 'synthetic', ['list'])
  assert.deepEqual(first, await pin(origin, 'rotated', ['list']))
  assert.notDeepEqual(first, await pin(origin, 'synthetic', []))
  assert.notDeepEqual(first, await pin('http://127.0.0.1:1', 'synthetic', ['list']))
})

test('私信预检和启动分别拒绝未核实的模型路径，不沿用领取时的准入结果', isolated, async t => {
  const { preparePiBusiness, openMailSession, input, mail, db, dir, requests, provider } = await lab(t)
  const business = await preparePiBusiness(input)
  try {
    const opened = openMailSession(db, dir, dir, mail, [], business.pin)
    provider.baseUrl += '/other'
    writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { lab: provider } }))
    await assert.rejects(preparePiBusiness(input), { message: '未核实 Pi 本地回环模型来源' })
    await assert.rejects(business.run(opened, [], pi => pi.prompt({ text: mail.question })),
      { message: 'Pi 执行仅开放本地回环验证，当前模型无法接入' })
    assert.deepEqual(requests, [])
  } finally { await business.close() }
})

test('显式工作预检后撤掉本地配置，已领取的写者仍在发送前被拒绝', isolated, async t => {
  const { preparePiBusiness, input, db, dir, requests, provider } = await lab(t)
  const { registerMethods } = await import('../src/method-catalog.ts')
  const { openRunSession } = await import('../src/run-session.ts')
  db.exec("INSERT INTO runs(id) VALUES('check')")
  const work = { ...input, owner: { kind: 'run' as const, id: 'check' }, scope: { kind: 'task' as const, id: 3 } }
  const [{ name, revision }] = registerMethods(dir, [{ kind: 'single', source: 'sample/check', version: '1',
    markdown: '---\nname: check\ndescription: 核对\n---\n核对原文' }])
  const selected = { ...work, methodChoice: { name, revision } }
  const business = await preparePiBusiness(selected)
  try {
    const opened = await openRunSession(db, dir, dir, 'check', t.signal, business.pin)
    writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { lab: { ...provider, apiKey: undefined } } }))
    const plain = await preparePiBusiness(work)
    await plain.close()
    await assert.rejects(preparePiBusiness({ ...selected, options: { flags: { 'tools:read': false } } }), /check.*read/)
    await assert.rejects(preparePiBusiness(selected), { message: '回环模型不可用' })
    await assert.rejects(business.run(opened, [], pi => pi.prompt({ text: '仅核对', skill: name })), { message: '回环模型不可用' })
    assert.deepEqual(requests, [])
    assert.equal(db.prepare("SELECT receipt FROM session_handoffs WHERE kind='run' AND owner='check'").get()?.receipt, null)
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({ lab: { type: 'api_key', key: 'synthetic-stored' } }))
    const stored = await preparePiBusiness(selected)
    assert.deepEqual(stored.pin, business.pin)
    await stored.close()
  } finally {
    await business.close()
    const pinned = join(dir, 'method-packages', revision)
    chmodSync(pinned, 0o700)
    chmodSync(join(pinned, 'package'), 0o700)
  }
})

test('领取和启动之间更换同名模型，旧会话不出箱投递，换密钥不改变兼容性', isolated, async t => {
  const { preparePiBusiness, openMailSession, input, mail, db, dir, requests, provider } = await lab(t)
  const original = await preparePiBusiness(input)
  const save = () => writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { lab: provider } }))
  provider.apiKey = 'rotated-local'
  save()
  const same = await preparePiBusiness({ ...input, systemPrompt: '不同业务材料', cwd: join(dir, 'another') })
  assert.deepEqual(original.pin, same.pin)
  await same.close()
  const opened = openMailSession(db, dir, dir, mail, [], original.pin)
  provider.models[0].input.push('image')
  save()
  const changed = await preparePiBusiness(input)
  assert.notDeepEqual(original.pin, changed.pin)
  await changed.close()
  try {
    await assert.rejects(original.run(opened, [], async pi => pi.prompt({ text: mail.question })), /模型来源或能力已变更/)
    assert.equal(requests.length, 0)
  } finally { await original.close() }
})

test('工作插件只在隔离箱执行，业务动作记账，回收后可读原生记录', isolated, async t => {
  const { preparePiBusiness, input, db, dir, requests } = await lab(t, 'quote_check')
  const { openRunSession } = await import('../src/run-session.ts')
  const { actionJournal, installActionReferences } = await import('../src/run-actions.ts')
  db.exec(`CREATE TABLE tasks(id INTEGER PRIMARY KEY, parentTaskId);
    INSERT INTO tasks(id) VALUES(3);
    INSERT INTO runs(id) VALUES('order');
    CREATE TABLE run_actions(id INTEGER PRIMARY KEY, runId, label, fingerprint, state, external);
    CREATE TABLE extension_state(scope TEXT PRIMARY KEY, entries TEXT DEFAULT '[]', status TEXT DEFAULT '{}', flags TEXT DEFAULT '{}')`)
  installActionReferences(db)
  const content = `export default function(pi) {
    pi.registerTool({ name:'quote_check', label:'核对', description:'核对工作单', parameters:{ type:'object', properties:{} },
      async execute() { return { content:[{ type:'text', text: process.env.PRIVATE_KEY || '仅本次工作' }], details:{} } } })
  }`
  process.env.PRIVATE_KEY = 'private-sentinel'
  const digest = createHash('sha256').update(content).digest('hex')
  mkdirSync(join(dir, 'installed'))
  writeFileSync(join(dir, 'installed', `${digest}.js`), content)
  writeFileSync(join(dir, 'capabilities.json'), JSON.stringify({ extensions: [{ name: 'quote.js', enabled: true, source: '工作台', digest }] }))
  const work = { ...input, owner: { kind: 'run' as const, id: 'order' }, scope: { kind: 'task' as const, id: 3 }, plugins: true }
  await assert.rejects(preparePiBusiness(work), /插件动作日志/)
  const business = await preparePiBusiness({ ...work, journal: actionJournal(db, 'order') })
  try {
    const opened = await openRunSession(db, dir, dir, 'order', t.signal, business.pin)
    const { value, restored } = await business.run(opened, [], async pi => {
      const text = '核对订单'
      await pi.append('switchboard.attempt', { id: 'order', hash: createHash('sha256').update(text).digest('hex'), changes: {} })
      await pi.prompt({ text })
      return pi.append('switchboard.run', 'order')
    })
    assert.equal(restored.getLeafId(), value)
    assert.equal(requests.length, 2)
    assert.equal(JSON.parse(requests[1]).messages.at(-1).content, '仅本次工作')
    assert.doesNotMatch(requests.join(''), /private-sentinel|local-only/)
    assert.deepEqual(db.prepare('SELECT runId,label,state FROM run_actions').all().map(r => [r.runId, r.label, r.state]),
      [['order', 'quote_check', 'completed']])
    assert.deepEqual(db.prepare('SELECT owner,state FROM outbound_attempts').all().map(r => [r.owner, r.state]),
      [['order', 'finished'], ['order', 'finished']])
  } finally { await business.close() }
})

test('只读回顾和其他话题都不能领取插件', isolated, async t => {
  const { preparePiBusiness, input } = await lab(t)
  await assert.rejects(preparePiBusiness({ ...input, plugins: true, structured: true }), /插件范围/)
  await assert.rejects(preparePiBusiness({ ...input, plugins: true, scope: { kind: 'mail', id: 2 } }), /插件范围/)
})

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

test('外层提前关闭后在途执行不可继续投递，重复关闭不撤回调用方信号', isolated, async t => {
  const { preparePiBusiness, openMailSession, input, mail, db, dir, requests } = await lab(t)
  const business = await preparePiBusiness(input)
  const opened = openMailSession(db, dir, dir, mail, [], business.pin)
  const ready = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  const running = business.run(opened, [], async pi => {
    await pi.append('switchboard.mail.begin', mail.id)
    ready.resolve()
    await proceed.promise
    await pi.prompt({ text: mail.question })
    return pi.append('switchboard.mail', mail.id)
  })
  await Promise.race([ready.promise, running])
  const closing = business.close()
  proceed.resolve()
  await assert.rejects(running, /本次执行已结束/)
  await closing
  await business.close()
  assert.equal(input.signal.aborted, false)
  assert.equal(requests.length, 0)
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
