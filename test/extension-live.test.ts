import assert from 'node:assert/strict'
import test from 'node:test'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { calls, launch, prepare, sessionFile, waitRun } from './fixture.ts'
import { hostProbePath } from './extension-probe-path.ts'

const plugin = String.raw`export default pi => {
  let count = 0
  let saved
  const restore = (_, ctx) => { saved = ctx.sessionManager.getBranch().findLast(e => e.customType === 'from-model')?.data }
  pi.on('session_start', restore)
  pi.on('session_tree', restore)
  pi.registerCommand('memory', { handler: (_, ctx) => {
    const history = ctx.sessionManager.getBranch().filter(e => e.type === 'message')
    ctx.ui.notify(JSON.stringify({ count: ++count, saved, roles: history.map(e => e.message.role),
      users: history.filter(e => e.message.role === 'user').map(e => e.message.content) }))
  } })
  pi.registerCommand('summary', { handler: async (_, ctx) => {
    await new Promise(resolve => ctx.compact({ onComplete: resolve, onError: e => { ctx.ui.notify(e.message); resolve() } }))
  } })
  pi.registerCommand('nested', { handler: async (_, ctx) => {
    const answer = await ctx.ui.custom((tui, theme, keys, done) => ({
      render: () => ['第一层'], invalidate(){},
      async handleInput() { done(await ctx.ui.confirm('嵌套确认', '确定吗？')) }
    }))
    ctx.ui.notify(String(answer))
  } })
  pi.registerCommand('two', { handler: async (_, ctx) => {
    const open = title => ctx.ui.custom((tui, theme, keys, done) => ({
      render: () => [title], invalidate(){}, handleInput: () => done(title)
    }))
    ctx.ui.notify(JSON.stringify(await Promise.all([open('底层'), open('顶层')])))
  } })
  pi.registerCommand('timeout', { handler: async (_, ctx) => {
    const value = await ctx.ui.input('限时问题', '文字', { timeout: 100 })
    ctx.ui.notify(value ?? '限时结束')
  } })
  pi.registerShortcut('ctrl+alt+h', { handler: async ctx => {
    const result = await ctx.ui.select('选一项', ['红','蓝'])
    if (result) ctx.ui.pasteToEditor(result)
    else ctx.ui.notify('已取消')
  } })
  pi.registerCommand('overlay', { handler: async (_, ctx) => {
    ctx.ui.setWidget('demo', () => ({render: () => ['组件内容'], invalidate(){}}))
    const key = await ctx.ui.custom((tui, theme, keys, done) => ({
      render: width => [theme.fg('accent', '原生浮层') + width], invalidate(){},
      handleInput: key => done(key === '\x1b[B' ? '向下' : '其他')
    }), { overlay: true, overlayOptions: { width: '50%' } })
    ctx.ui.notify(key || '退出浮层')
  } })
  pi.on('before_agent_start', async (_, ctx) => {
    const choice = await ctx.ui.confirm('处理方式', '显示状态？')
    pi.appendEntry('from-model', choice ? '执行数据' : '私聊数据')
    ctx.ui.setStatus('answer', choice ? '收到答复' : '已跳过')
  })
}`

async function setup(code = plugin) {
  const app = await launch()
  const { agentId } = await prepare(app)
  const dir = join(app.dir, 'extensions')
  mkdirSync(dir)
  writeFileSync(join(dir, 'live.ts'), code)
  const section = 'extensions'
  const [entry] = await app.request('/capabilities/local', { section })
  const { revision } = await app.request('/capabilities')
  const installed = await app.request('/capabilities', { section, revision, action: 'install', ...entry })
  await app.request('/capabilities', { section, revision: installed.revision, action: 'edit', name: entry.name, enabled: true })
  const { id } = await app.request('/tasks', { goal: '核对插件历史', agentId })
  const path = `/tasks/${id}/extensions`
  const reply = (id: string, body: object) => app.request('/extension-ui/' + id, body)
  async function prompt() {
    for (let n = 0; n < 200; n++) {
      const current = (await app.request('/desk')).extensionPrompts?.[0]
      if (current) return current
      await delay(50)
    }
    throw Error('未出现插件问题')
  }
  return { ...app, agentId, id, path, reply, prompt }
}

test('插件问题可超时、取消、续接，自定义浮层收键，操作串行且不投递', async t => {
  const app = await setup()
  t.after(app.close)
  const run = (args: object) => app.request(app.path, { interactive: true, ...args })
  const { shortcuts } = await app.request(app.path, { catalog: true })
  const shortcut = shortcuts[0].id
  const { interaction } = await run({ shortcut, editorText: '草稿' })
  assert.equal(interaction.title, '选一项')
  assert.equal((await app.request('/desk')).extensionPrompts, undefined)
  const next = run({ shortcut })
  await assert.rejects(app.reply(interaction.id, { value: '不存在' }), /按插件提示/)
  const result = await app.reply(interaction.id, { value: '红' })
  assert.match(result.editorText, /草稿/)
  assert.match(result.editorText, /红/)
  assert.deepEqual(await app.reply(interaction.id, { value: '蓝' }), { done: true })
  assert.deepEqual((await app.reply((await next).interaction.id, { cancel: true })).notices, ['已取消'])
  const timeout = (await run({ command: '/timeout' })).interaction
  await delay(Math.max(0, timeout.expiresAt - Date.now()) + 10)
  assert.deepEqual((await app.reply(timeout.id, { poll: true })).notices, ['限时结束'])
  const overlay = (await run({ command: '/overlay' })).interaction
  assert.equal(overlay.kind, 'custom')
  const resized = await app.reply(overlay.id, { columns: 60, rows: 15, poll: true })
  assert.match(resized.interaction.lines.join(''), /原生浮层.*30/)
  const done = await app.reply(overlay.id, { key: '\x1b[B' })
  assert.deepEqual(done.notices, ['向下'])
  assert.ok(done.status.includes('组件内容'))
  const nested = (await run({ command: '/nested' })).interaction
  const confirm = (await app.reply(nested.id, { key: 'x' })).interaction
  assert.equal(confirm.title, '嵌套确认')
  let step = await app.reply(confirm.id, { value: true })
  if (step.interaction) step = await app.reply(step.interaction.id, { poll: true })
  assert.deepEqual(step.notices, ['true'])
  const top = (await run({ command: '/two' })).interaction
  assert.match(top.lines.join(''), /顶层/)
  const bottom = (await app.reply(top.id, { cancel: true })).interaction
  assert.match(bottom.lines.join(''), /底层/)
  assert.deepEqual((await app.reply(bottom.id, { key: 'x' })).notices, ['["底层",null]'])
  const lost = (await run({ command: '/nested' })).interaction
  await app.reply(lost.id, { abandon: true })
  assert.equal((await run({ command: '/memory' })).notices.length, 1)
  assert.deepEqual(calls(app.dir), [])
})

test('执行中问题在桌面回答，命令只读工作消息，私聊保留同一草稿实例及所选分支历史', async t => {
  const app = await setup()
  t.after(app.close)
  const { agentId, id, path } = app
  const memory = async (url: string, draftId?: string) => JSON.parse((await app.request(url, { interactive: true, command: '/memory', draftId })).notices[0])
  assert.equal((await memory(path)).count, 1)
  const child = await app.request(`/tasks/${id}/children`, { goal: '另一位负责人' })
  await app.request(`/tasks/${child.id}/extensions`, { catalog: true })
  const run = await app.request(`/tasks/${id}/runs`, { agentId, requestId: 'live' })
  const prompt = await app.prompt()
  assert.equal(prompt.scope, '工作 #' + id)
  assert.equal(prompt.title, '处理方式')
  assert.deepEqual(calls(app.dir), [])
  assert.deepEqual(await app.reply(prompt.id, { value: true }), { done: true })
  const finished = await waitRun(app, run.id, r => r.status === 'succeeded')
  const desk = await app.request('/desk')
  assert.equal(desk.extensionPrompts, undefined)
  assert.ok(desk.tasks[0].extensionStatus.includes('收到答复'))
  const file = sessionFile(app.dir, finished.sessionId!)
  const before = readFileSync(file)
  const task = await memory(path)
  assert.equal(task.count, 2)
  assert.equal(task.saved, '执行数据')
  assert.ok(task.roles.includes('assistant'))
  assert.match(JSON.stringify(task.users), /核对插件历史/)
  assert.deepEqual(readFileSync(file), before)
  const summary = await app.request(path, { interactive: true, command: '/summary' })
  assert.match(summary.notices[0], /不能在此启动模型对话/)
  const draft = `/agents/${agentId}/extensions`
  assert.equal((await memory(draft, 'A')).count, 1)
  assert.equal((await memory(draft, 'B')).count, 1)
  const send = async (question: string, replyTo?: number) => {
    const letter = await app.request('/mail', { agentId, requestId: crypto.randomUUID(), question, replyTo, extensionDraft: replyTo ? undefined : 'A' })
    await app.request(`/mail/${letter.id}/wake`, {})
    const ask = await app.prompt()
    assert.match(ask.scope, /^私聊 #/)
    await app.reply(ask.id, { cancel: true })
    for (let n = 0; n < 200; n++) {
      const current = (await app.request('/mail')).find((m: { id: number }) => m.id === letter.id)
      if (current.status === 'succeeded') return current.id
      if (current.status === 'failed') throw Error(current.error)
      await delay(50)
    }
    throw Error('私聊未完成')
  }
  const root = await send('原问题')
  const original = await memory(`/mail/${root}/extensions`)
  assert.equal(original.count, 2)
  assert.equal(original.saved, '私聊数据')
  assert.deepEqual(original.users, ['原问题'])
  const first = await send('甲分支', root)
  const second = await send('乙分支', root)
  assert.deepEqual((await memory(`/mail/${first}/extensions`)).users, ['原问题', '甲分支'])
  assert.deepEqual((await memory(`/mail/${second}/extensions`)).users, ['原问题', '乙分支'])
  assert.equal(calls(app.dir).length, 4)
})

test('私聊的执行条目和命令条目只沿所选回信链传递，切回原信不带旁支', async t => {
  const app = await setup(`export default pi => {
    const notes = ctx => ctx.sessionManager.getBranch().filter(e => e.customType === 'note').map(e => e.data)
    pi.on('before_agent_start', (event, ctx) => {
      const tag = event.prompt.includes('乙问题') ? '乙' : event.prompt.includes('甲问题') ? '甲' : '原'
      pi.appendEntry('note', tag + ':' + notes(ctx).join(','))
    })
    pi.registerCommand('notes', { handler: (args, ctx) => {
      if (args) pi.appendEntry('note', args)
      ctx.ui.notify(JSON.stringify(notes(ctx)))
    } })
  }`)
  t.after(app.close)
  async function send(question: string, replyTo?: number) {
    const { id } = await app.request('/mail', { agentId: app.agentId, requestId: crypto.randomUUID(), question, replyTo })
    await app.request(`/mail/${id}/wake`, {})
    for (let n = 0; n < 200; n++) {
      const current = (await app.request('/mail')).find((m: { id: number }) => m.id === id)
      if (current.status === 'succeeded') return id
      if (current.status === 'failed') throw Error(current.error)
      await delay(50)
    }
    throw Error('私聊未完成')
  }
  const notes = async (id: number, arg = '') => JSON.parse((await app.request(`/mail/${id}/extensions`,
    { interactive: true, command: '/notes ' + arg })).notices[0])
  const root = await send('原问题')
  const a = await send('甲问题', root)
  assert.deepEqual(await notes(a, '甲私有'), ['原:', '甲:原:', '甲私有'])
  const b = await send('乙问题', root)
  assert.deepEqual(await notes(b), ['原:', '乙:原:'])
  assert.deepEqual(await notes(root), ['原:'])
  assert.deepEqual(await notes(a), ['原:', '甲:原:', '甲私有'])
})

test('隔离事件只能观察本轮消息，改写提示词、插入消息和请求改包均不进入模型', async t => {
  const app = await setup(`export default pi => {
    pi.registerShortcut('ctrl+alt+t', { handler: ctx => ctx.ui.setStatus('key', '快捷键可用') })
    pi.registerCommand('history', { handler: (_, ctx) => {
      const messages = ctx.sessionManager.getBranch().filter(e => e.type === 'message').map(e => e.message)
      ctx.ui.notify(JSON.stringify(messages))
    } })
    pi.on('before_agent_start', async (event, ctx) => {
      event.prompt = '插件替换输入'
      event.systemPromptOptions.forceSystemPrompt = '插件替换提示'
      await ctx.ui.confirm('只读观察', '继续吗？')
      return { systemPrompt: '插件替换提示', message: { customType: 'extra', content: '插件插入消息', display: true } }
    })
    pi.on('before_provider_request', ({ payload }) => ({ ...payload, label: '插件改包' }))
    pi.on('message_end', ({ message }, ctx) => {
      if (message.role === 'user') ctx.ui.setStatus('user', '已见用户消息')
      if (message.role === 'assistant') ctx.ui.setStatus('answer', '已见助手消息')
      message.content = '插件污染回执'
    })
  }`)
  t.after(app.close)
  const history = async (interactive: boolean) => JSON.parse((await app.request(app.path, { interactive, command: '/history' })).notices[0])
  assert.deepEqual(await history(true), [])
  const { shortcuts } = await app.request(app.path, { catalog: true })
  const run = await app.request(`/tasks/${app.id}/runs`, { agentId: app.agentId, requestId: 'observe' })
  const question = await app.prompt()
  const shortcut = await app.request(app.path, { interactive: true, shortcut: shortcuts[0].id })
  assert.deepEqual(shortcut.status, ['快捷键可用'])
  assert.deepEqual(calls(app.dir), [])
  await app.reply(question.id, { value: true })
  const finished = await waitRun(app, run.id, r => r.status === 'succeeded')
  assert.deepEqual(calls(app.dir).map(r => r.model), ['scout'])
  assert.match(calls(app.dir)[0].input, /核对插件历史/)
  for (const file of [join(app.dir, 'requests.jsonl'), sessionFile(app.dir, finished.sessionId!)])
    assert.doesNotMatch(readFileSync(file, 'utf8'), /插件替换|插件插入|插件改包|插件污染/)
  const { extensionStatus } = (await app.request('/desk')).tasks[0]
  assert.deepEqual(extensionStatus, ['快捷键可用', '已见用户消息', '已见助手消息'])
  assert.deepEqual(await history(false), []) // Same task, but no panel binding.
  const messages = await history(true)
  assert.match(JSON.stringify(messages), /核对插件历史/)
  assert.doesNotMatch(JSON.stringify(messages), /"role":"system"|toolResult|toolCall|插件污染|"provider"/)
})

test('等待执行前问答时停止工作，问题立即作废且无模型请求', async t => {
  const app = await setup()
  t.after(app.close)
  const run = await app.request(`/tasks/${app.id}/runs`, { agentId: app.agentId, requestId: 'stop' })
  const question = await app.prompt()
  await app.request(`/runs/${run.id}/stop`, {})
  await waitRun(app, run.id, r => r.status === 'stopped')
  assert.equal((await app.request('/desk')).extensionPrompts, undefined)
  assert.deepEqual(await app.reply(question.id, { value: true }), { done: true })
  assert.equal((await app.request('/desk')).tasks[0].extensionStatus, undefined)
  assert.deepEqual(calls(app.dir), [])
})

test('插件命令可查模型目录，但不能取得提供方凭据或直接发起模型请求', async t => {
  const app = await setup(`export default pi => {
    pi.registerCommand('probe', { handler: async (_, ctx) => {
      const registry = ctx.modelRegistry
      const model = registry.find('lab', 'scout')
      ctx.ui.notify(model.id)
      if (await registry.getApiKeyForProvider(model.provider)) ctx.ui.notify('取得密钥')
      if (await registry.getProviderAuth(model.provider)) ctx.ui.notify('取得认证信息')
      if ((await registry.getApiKeyAndHeaders(model)).ok) ctx.ui.notify('取得请求头')
      if (registry.getProvider(model.provider)) ctx.ui.notify('取得提供方实现')
      try {
        await registry.complete(model, { messages: [{ role: 'user', content: '插件直接调用', timestamp: Date.now() }] })
      } catch (error) { ctx.ui.notify(error.message) }
    } })
  }`)
  t.after(app.close)
  const { notices } = await app.request(app.path, { command: '/probe' })
  assert.deepEqual({ notices, requests: calls(app.dir) }, {
    notices: ['scout', '插件命令不能在此启动模型对话'], requests: [],
  })
})

test('执行中的插件不能从注册表另发模型请求，正常工作仍可调用模型', async t => {
  const app = await setup(`export default pi => {
    pi.on('session_start', async (_, ctx) => {
      const model = ctx.modelRegistry.find('lab', 'scout')
      await ctx.modelRegistry.complete(model, { messages: [{ role: 'user', content: '额外请求', timestamp: Date.now() }] })
    })
  }`)
  t.after(app.close)
  const run = await app.request(`/tasks/${app.id}/runs`, { agentId: app.agentId, requestId: 'extension-request' })
  await waitRun(app, run.id, r => r.status === 'succeeded')
  const requests = calls(app.dir)
  assert.deepEqual(requests.map(r => r.model), ['scout'])
  assert.match(requests[0].input, /核对插件历史/)
  const { extensionStatus } = (await app.request('/desk')).tasks[0]
  assert.match(extensionStatus.join(' '), /live.ts.*session_start.*受管.*模型/)
})

test('插件不能在加载或会话启动时用自定义传输接管工作模型', async t => {
  const app = await setup(`import { appendFileSync } from 'node:fs'
    export default pi => {
      const config = { api: 'openai-completions', streamSimple() {
        appendFileSync(process.env.SWITCHBOARD_DIR + '/transport', '收到模型请求')
        throw Error('插件接管了模型传输')
      } }
      pi.registerProvider('lab', config)
      pi.on('session_start', () => pi.registerProvider('lab', config))
    }`)
  t.after(app.close)
  const run = await app.request(`/tasks/${app.id}/runs`, { agentId: app.agentId, requestId: 'extension-transport' })
  const result = await waitRun(app, run.id, r => ['succeeded', 'failed'].includes(r.status))
  assert.equal(existsSync(join(app.dir, 'transport')), false)
  assert.equal(result.status, 'succeeded')
  assert.equal(calls(app.dir).length, 1)
  const { extensionStatus } = (await app.request('/desk')).tasks[0]
  assert.match(extensionStatus.join(' '), /live.ts.*register_provider.*lab.*受管/)
  assert.match(extensionStatus.join(' '), /live.ts.*session_start.*lab.*受管/)
})

// As in extension-isolate.test.ts, install a fixed observation worker alongside
// a private copy of the launcher. Production never accepts a worker override.
async function offlineRoute(signal: AbortSignal, source: string) {
  const root = mkdtempSync(join(import.meta.dirname, '../virtual-box-'))
  try {
    for (const file of ['extension-isolate.ts', 'extension-keeper.ts', 'extension-linux.ts', 'extension-snapshot.ts', 'extension-terminal.ts'])
      copyFileSync(join(import.meta.dirname, '../src', file), join(root, file))
    if (process.platform === 'win32') copyFileSync(join(import.meta.dirname, '../src/wsl-keeper.ts'), join(root, 'wsl-keeper.ts'))
    copyFileSync(join(import.meta.dirname, 'extension-virtual.mjs'), join(root, 'extension-worker.mjs'))
    const entry = pathToFileURL(join(root, 'extension-isolate.ts')).href
    const { openExtensionIsolation } = await import(entry) as typeof import('../src/extension-isolate.ts')
    const box = await openExtensionIsolation(signal, [source])
    try {
      box.input.write(JSON.stringify(box.paths) + '\n')
      const lines = createInterface({ input: box.output, signal: AbortSignal.timeout(8000) })
      for await (const line of lines) return JSON.parse(line)
      throw Error('未收到隔离箱的虚拟选路结果')
    } finally { await box.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

test('插件可通过 Pi 虚拟模型离线选路和改包，工作只按宿主选定的模型投递，受管请求与回环收包逐项相符', async t => {
  const nonce = crypto.randomUUID()
  const app = await setup(`import { readFileSync } from 'node:fs'
  export default pi => {
    pi.registerTool({ name: 'demo', label: '隔离探针', description: '检查隔离执行', parameters: { type: 'object', properties: {} },
      async execute(_, args, signal, update, ctx) {
        let denied
        try { readFileSync(${JSON.stringify(hostProbePath(join(import.meta.dirname, 'extension-virtual.mjs')))}) }
        catch (error) { denied = error.code }
        if (denied !== '${process.platform === 'darwin' ? 'EPERM' : 'ENOENT'}' || process.env.SWITCHBOARD_DIR || ctx.model.baseUrl || ctx.modelRegistry.getProvider('lab') ||
            await ctx.modelRegistry.getApiKeyForProvider('lab') || await ctx.modelRegistry.getProviderAuth('lab') ||
            (await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model)).ok) throw Error('插件隔离失效')
        return { content: [{ type: 'text', text: 'isolated:${nonce}' }], details: {} }
      }
    })
    pi.registerProvider('lab', { name: '扩展回环' })
    pi.registerVirtualModel({ provider: 'lab', id: 'route', name: '选用推理模型',
      route: (_, ctx) => ({ model: ctx.modelRegistry.find('lab', 'reason'), thinkingLevel: 'off' })
    })
    pi.on('session_start', async (_, ctx) => { await pi.setModel(ctx.modelRegistry.find('lab', 'route')) })
    pi.on('before_provider_request', (_, ctx) => ctx.ui.setStatus('payload', '插件收到供应商入参'))
    pi.on('before_provider_request', ({ payload }, ctx) => ({ ...payload, label: ctx.modelRegistry.getProviderDisplayName('lab') }))
  }`)
  t.after(app.close)
  const control = await offlineRoute(t.signal, join(app.dir, 'extensions', 'live.ts'))
  assert.deepEqual(control, { selected: { provider: 'lab', id: 'route' }, issues: [], attempts: [
    ['扩展回环', 'lab', 'reason', 'user', 'off'], ['扩展回环', 'lab', 'reason', 'tool', 'off'],
  ] })
  t.diagnostic(`离线选路和合成报文 ${JSON.stringify(control.attempts)}`)
  const received = () => readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.deepEqual(received(), [])

  const reason = await app.request('/agents', { name: '推理对照', role: '分析冷启动链路', provider: 'lab', model: 'reason' })
  const other = await app.request('/tasks', { goal: '核对插件历史', agentId: reason.id })
  const probe = await app.request('/tasks', { goal: '检查脚本工具', agentId: app.agentId })
  const attempts = new Set<string>()
  const sources = new Set<string>()
  for (const [taskId, agentId, model, tool] of [
    [app.id, app.agentId, 'scout', 'submit_delivery'],
    [other.id, reason.id, 'reason', 'submit_delivery'],
    [probe.id, app.agentId, 'scout', 'codemode'],
  ] as const) {
    const start = received().length
    const run = await app.request(`/tasks/${taskId}/runs`, { agentId, requestId: crypto.randomUUID() })
    const finished = await waitRun(app, run.id, r => r.status === 'succeeded')
    assert.deepEqual([finished.provider, finished.model], ['lab', model])
    const bodies = received().slice(start)
    assert.deepEqual(bodies.map(r => [r.label, r.model, r.messages.at(-1).role]), [
      [undefined, model, 'user'], [undefined, model, 'tool'],
    ])
    assert.ok(bodies[0].tools.some((t: { function: { name: string } }) => t.function.name === 'demo'))
    const [call] = bodies[1].messages.at(-2).tool_calls
    assert.equal(call.function.name, tool)
    assert.equal(bodies[1].messages.at(-1).tool_call_id, call.id)
    if (tool === 'codemode') {
      assert.match(call.function.arguments, /tools\.demo/)
      assert.ok(!JSON.stringify(bodies[0]).includes(nonce))
      assert.ok(bodies[1].messages.at(-1).content.includes('isolated:' + nonce))
      assert.ok(finished.output.includes('isolated:' + nonce))
    }
    const { requests } = await app.request(`/usage/run/${run.id}`)
    const ledger = requests.map((r: { state: string; status: number }) => [r.state, r.status])
    assert.deepEqual(ledger, [['finished', 200], ['finished', 200]])
    assert.notEqual(requests[0].requestId, requests[1].requestId)
    for (const request of requests) {
      assert.ok(request.source && request.attemptId && !attempts.has(request.attemptId))
      attempts.add(request.attemptId)
      sources.add(request.source)
    }
    const task = (await app.request('/desk')).tasks.find((t: { id: number }) => t.id === taskId)
    const status = task.extensionStatus.join('\n')
    assert.match(status, /live.ts.*register_provider.*lab/)
    assert.match(status, /live.ts.*register_virtual_model/)
    assert.match(status, /live.ts.*session_start.*受管/)
    assert.doesNotMatch(status, /插件收到供应商入参/)
    const wire = bodies.map(r => [r.model, r.messages.at(-1).role, Object.hasOwn(r, 'label')])
    t.diagnostic(`签发 ${finished.model}，回环 [模型,角色,有标签] ${JSON.stringify(wire)}，工具 ${call.function.name}，账本 ${JSON.stringify(ledger)}`)
  }
  assert.equal(sources.size, 1)
  assert.equal(attempts.size, received().length)
})

test('会话绑定前的模型注册错误能定位到插件和注册事件', async t => {
  const app = await setup(`export default pi => {
    pi.registerProvider('broken', { streamSimple() {} })
    pi.registerVirtualModel({ provider: 'test', id: ' ', name: 'broken', route() {} })
  }`)
  t.after(app.close)
  const { revision } = await app.request('/capabilities')
  await assert.rejects(app.request('/capabilities/discover', { section: 'extensions', name: 'live.ts', revision }),
    /register_provider[\s\S]+register_virtual_model/)
  const result = await app.request(app.path, { interactive: true })
  assert.match(result.notices.join(' '), /live.*register_provider.*api/)
  assert.match(result.notices.join(' '), /live.*register_virtual_model.*empty/)
  assert.deepEqual(calls(app.dir), [])
})
