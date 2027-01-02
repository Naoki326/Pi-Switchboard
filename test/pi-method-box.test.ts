import assert from 'node:assert/strict'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import test, { type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { openWorkspace } from '../src/development.ts'
import { registerMethods, selectMethod } from '../src/method-catalog.ts'
import { openPiIsolation } from '../src/pi-isolate.ts'
import { methodRead } from '../src/pi-method-read.ts'
import { openMethodPackage, pinMethodPackage, type MethodPackage } from '../src/method-package.ts'

const isolated = { skip: !['darwin', 'linux', 'win32'].includes(process.platform), timeout: 12000 }

function fixture(t: TestContext) {
  const store = realpathSync(mkdtempSync(join(tmpdir(), 'sb methods-')))
  t.after(() => {
    for (const item of readdirSync(store, { recursive: true, withFileTypes: true })) {
      if (item.isDirectory()) chmodSync(join(item.parentPath, item.name), 0o700)
    }
    rmSync(store, { recursive: true, force: true })
  })
  const root = join(store, 'revision')
  const entry = 'tools/check/SKILL.md'
  mkdirSync(join(root, 'tools/check/playbooks'), { recursive: true })
  mkdirSync(join(root, 'tools/other'))
  writeFileSync(join(root, entry), '---\nname: check\ndescription: 检查\ndisable-model-invocation: true\n---\n按原表核对。\n')
  writeFileSync(join(root, 'tools/other/SKILL.md'), '---\nname: other\ndescription: 参考\n---\n相邻资料。\n')
  writeFileSync(join(root, 'tools/check/worker.md'), '先读手册。')
  writeFileSync(join(root, 'tools/check/playbooks/compare.md'), '原始顺序')
  writeFileSync(join(root, 'tools/check/check'), '#!/bin/bash\nexit 42\n', { mode: 0o755 })
  writeFileSync(join(root, 'tools/check/data.bin'), Buffer.from([255, 0, 1]))
  writeFileSync(join(store, 'private'), '本次未选')
  return { store: join(store, 'pins'), source: { kind: 'directory' as const, source: 'test', version: '1', root, entry } }
}

async function nativeInput(t: TestContext, methodPackage: MethodPackage, message: string) {
  const box = await openPiIsolation(t.signal, { kind: 'execution', methodPackage })
  t.after(() => box.close())
  const lines = createInterface({ input: box.output, signal: t.signal })
  const frames = createInterface({ input: box.bridge, signal: t.signal })
  box.bridge.write(JSON.stringify({ type: 'configure', systemPrompt: '只读', tools: [], model: {
    input: ['text'], contextWindow: 128000, maxTokens: 8192, reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } }) + '\n')
  box.input.write('{"type":"get_commands"}\n')
  for await (const line of lines) {
    const response = JSON.parse(line)
    if (response.command !== 'get_commands') continue
    const skills = response.data.commands.filter((c: { source: string }) => c.source === 'skill')
    assert.deepEqual(skills.map((c: { name: string }) => c.name), ['skill:check'])
    assert.ok(box.method && isAbsolute(box.method.root))
    assert.notEqual(box.method.root, methodPackage.root)
    assert.equal(box.method.entry, join(box.method.root, methodPackage.entry))
    box.input.write(JSON.stringify({ type: 'prompt', message }) + '\n')
    for await (const frame of frames) {
      const { type, context } = JSON.parse(frame)
      assert.equal(type, 'model')
      const text = context.messages.at(-1).content[0].text
      assert.ok(!frame.includes(methodPackage.root))
      await box.close()
      assert.ok(!existsSync(box.method.root))
      return { method: box.method, text }
    }
    assert.fail('未收到 Pi 展开后的输入')
  }
  assert.fail('未收到原生发现列表')
}

test('只发现选定入口，标准 RPC 显式命令展开到箱内原层级，交回工作者绝对路径', isolated, async t => {
  const { store, source } = fixture(t)
  const { method, text } = await nativeInput(t, pinMethodPackage(store, source), '/skill:check 今日订单')
  assert.equal(method.worker, join(dirname(method.entry), 'worker.md'))
  assert.ok(text.includes(`<skill name="check" location="${method.entry}">`), text)
  assert.match(text, /按原表核对。\n<\/skill>\n\n今日订单$/)
})

test('开发副本不能直接运行 Pi 只读包的脚本，仍能按另一册修改并核验项目', isolated, async t => {
  const { store, source } = fixture(t)
  const project = join(dirname(store), 'project')
  mkdirSync(project)
  mkdirSync(store)
  writeFileSync(join(project, 'order'), '倒序')
  const compare = 'tools/check/playbooks/compare.md'
  const release = 'tools/check/playbooks/release.md'
  const script = 'tools/check/check'
  writeFileSync(join(source.root, release), '运行检查脚本')
  const [{ name, revision, handbookGaps }] = registerMethods(store, [{ ...source, requirements: {
    [compare]: { worker: 'tools/check/worker.md' }, [release]: { executables: [script] },
  } }])
  assert.deepEqual(handbookGaps.map(gap => gap.book), [release])
  const methodPackage = selectMethod(store, { name, revision })
  const workspace = await openWorkspace(store, crypto.randomUUID(), project)
  try {
    const box = await openPiIsolation(t.signal, { kind: 'execution', methodPackage })
    try {
      assert.ok(box.method)
      const { root } = box.method
      const file = join(root, script)
      if (process.platform === 'win32') assert.match(readFileSync(file, 'utf8'), /exit 42/)
      else assert.ok(statSync(file).mode & 0o100)
      const denied = await workspace.command(`'${file.replaceAll("'", "'\\''")}'`, t.signal, 4)
      assert.equal(denied.code, process.platform === 'darwin' ? 126 : 127, denied.text)
      const read = methodRead(methodPackage, root)
      const result = await read.execute('compare', { path: join(root, compare) }, t.signal, () => {})
      const part = result.content[0]
      assert.ok(part.type === 'text' && part.text === '原始顺序')
      await workspace.write('order', part.text)
      const check = await workspace.command('grep -Fx 原始顺序 order', t.signal, 4)
      assert.equal(check.code, 0, check.text)
      assert.equal(check.text.trim(), '原始顺序')
      assert.deepEqual((await workspace.snapshot()).files, ['order'])
      assert.equal(readFileSync(join(project, 'order'), 'utf8'), '倒序')
    } finally { await box.close() }
  } finally { await workspace.close() }
})

test('封存单文件不生成 worker，普通输入引用手动命令时不展开', isolated, async t => {
  const { store } = fixture(t)
  const markdown = '---\nname: check\ndescription: 检查\ndisable-model-invocation: true\n---\n单文件内容。'
  const pkg = pinMethodPackage(store, { kind: 'single', source: 'manual', version: '1', markdown })
  const literal = '/skill:check 今日订单'
  const { method, text } = await nativeInput(t, pkg, '/sb-input ' + JSON.stringify({ text: literal }))
  assert.equal(method.worker, undefined)
  assert.equal(text, literal)
})

test('双入口、调换入口和封存包丢失在派发前受阻，不把宿主路径带给调用者', isolated, async t => {
  const { store, source } = fixture(t)
  const methodPackage = pinMethodPackage(store, source)
  const options = { kind: 'execution' as const, methodPackage }
  await assert.rejects(openPiIsolation(t.signal, { ...options, skill: { name: 'old', content: '旧正文' } }), /一个方法入口/)
  await assert.rejects(openPiIsolation(t.signal, {
    ...options, methodPackage: { ...methodPackage, entry: 'tools/other/SKILL.md' },
  }), /方法包/)
  renameSync(store, store + '-offline')
  await assert.rejects(openPiIsolation(t.signal, options), error => {
    assert.ok(error instanceof Error)
    assert.ok(!error.message.includes(store), error.message)
    assert.ok(error.message.includes(methodPackage.revision))
    return true
  })
})

// Keep the production CLI and sandbox. Only the diagnostic install reports file access on fd 5.
async function diagnostic(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sb native-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const app = join(import.meta.dirname, '..')
  const agent = 'node_modules/@earendil-works/pi-coding-agent'
  for (const file of ['src/pi-isolate.ts', 'src/pi-keeper.ts', 'src/pi-launch.ts', 'src/macos-sandbox-members.ts',
    `${agent}/package.json`, `${agent}/dist/bundle`, 'node_modules/jiti']) {
    cpSync(join(app, file), join(root, file), { recursive: true })
  }
  if (process.platform === 'win32') {
    for (const file of ['pi-method-box.ts', 'windows-sandbox.ts']) {
      writeFileSync(join(root, 'src', file), `export * from '${pathToFileURL(join(app, 'src', file))}'`)
    }
  } else symlinkSync(join(app, 'src/pi-method-box.ts'), join(root, 'src/pi-method-box.ts'))
  writeFileSync(join(root, 'src/pi-bridge.mjs'), `
    import { connect, Socket } from 'node:net'
    import { spawnSync } from 'node:child_process'
    import { readFileSync, writeFileSync, statSync, chmodSync, renameSync } from 'node:fs'
    import { dirname, join } from 'node:path'
    import { createInterface } from 'node:readline'
    export default function (pi) {
      const bridge = new Socket({ fd: 5, readable: true, writable: true })
      pi.registerProvider('switchboard', {
        apiKey: 'local-placeholder', api: 'test', baseUrl: 'http://unused.invalid',
        models: [{ id: 'execution', name: 'test', reasoning: false, input: ['text'],
          contextWindow: 128000, maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
        streamSimple() { throw Error('禁止模型请求') },
      })
      function attempt(action) {
        try { action(); return 'allowed' } catch (error) { return error.code }
      }
      pi.on('session_start', (_, ctx) => {
        createInterface({ input: bridge }).on('line', async line => {
          const { worker, host, outside, port } = JSON.parse(line)
          const dir = dirname(worker)
          const read = path => readFileSync(path, 'utf8')
          const script = join(dir, 'check')
          const result = {
            sessionId: ctx.sessionManager.getSessionId(),
            worker: read(worker), handbook: read(join(dir, 'playbooks/compare.md')),
            sibling: read(join(dir, '../other/SKILL.md')), data: [...readFileSync(join(dir, 'data.bin'))],
            writeBits: statSync(dir).mode & 0o222, executable: statSync(script).mode & 0o111,
            exec: spawnSync(script, [], { timeout: 1000, stdio: 'ignore' }).error?.code,
            network: await new Promise(resolve => {
              const socket = connect(port, '127.0.0.1', () => { socket.destroy(); resolve('allowed') })
              if (process.platform === 'win32') socket.setTimeout(800, () => { socket.destroy(); resolve('ETIMEDOUT') })
              socket.on('error', error => resolve(error.code))
            }),
            denied: [attempt(() => read(host)), attempt(() => read(outside)),
              attempt(() => chmodSync(worker, 0o600)), attempt(() => writeFileSync(worker, '替换')),
              attempt(() => writeFileSync(join(dir, 'new'), '新增')), attempt(() => renameSync(worker, worker + '.old'))],
          }
          bridge.write(JSON.stringify(result) + '\\n')
        })
      })
    }`)
  const mod = await import(pathToFileURL(join(root, 'src/pi-isolate.ts')).href) as typeof import('../src/pi-isolate.ts')
  return mod.openPiIsolation
}

async function saveBranch(t: TestContext, box: Awaited<ReturnType<typeof openPiIsolation>>) {
  const lines = createInterface({ input: box.output, signal: t.signal })
  box.input.write('{"type":"set_session_name","name":"订单复核"}\n')
  for await (const line of lines) {
    const reply = JSON.parse(line)
    if (reply.type !== 'response') continue
    assert.ok(reply.success)
    if (reply.command === 'set_session_name') box.input.write('{"type":"get_state"}\n')
    if (reply.command === 'get_state') {
      const session = readFileSync(reply.data.sessionFile, 'utf8')
      assert.match(session, /订单复核/)
      return { session, id: reply.data.sessionId as string }
    }
  }
  assert.fail('原生会话未保存')
}

test('换源后原箱和重开分支只读原修订，不可改写、执行包内文件或读取宿主材料', { ...isolated, timeout: 30000 }, async t => {
  const { store, source } = fixture(t)
  const listener = createServer(socket => socket.destroy())
  listener.listen(0, '127.0.0.1')
  t.after(() => { listener.close() })
  await once(listener, 'listening')
  const address = listener.address()
  assert.ok(address && typeof address !== 'string')
  const { port } = address
  const open = await diagnostic(t)
  const original = pinMethodPackage(store, source)
  const header = { type: 'session', version: 3, id: crypto.randomUUID(), timestamp: new Date().toISOString(), cwd: '/original' }
  const live = await open(t.signal, { kind: 'execution', session: JSON.stringify(header) + '\n', methodPackage: original })
  t.after(() => live.close())
  const { session, id } = await saveBranch(t, live)
  assert.equal(id, header.id)
  writeFileSync(join(source.root, 'tools/check/playbooks/compare.md'), '更新顺序')
  const updated = pinMethodPackage(store, source)
  renameSync(source.root, source.root + '-offline')
  async function verify(box: Awaited<ReturnType<typeof open>>, handbook: string) {
    try {
      const lines = createInterface({ input: box.bridge, signal: t.signal })
      box.bridge.write(JSON.stringify({ port, worker: box.method?.worker, host: join(original.root, original.entry),
        outside: join(dirname(store), 'private') }) + '\n')
      for await (const line of lines) {
        const result = JSON.parse(line)
        assert.equal(result.worker, '先读手册。')
        assert.equal(result.handbook, handbook)
        assert.match(result.sibling, /相邻资料。/)
        assert.deepEqual(result.data, [255, 0, 1])
        if (process.platform === 'win32') {
          // Win32 does not execute the extensionless POSIX script that stat above verified.
          assert.equal(result.exec, 'ENOENT')
          assert.match(result.network, /^(EPERM|EACCES|ETIMEDOUT)$/)
        } else {
          assert.equal(result.executable, 0o111)
          assert.equal(result.exec, process.platform === 'linux' ? 'EACCES' : 'EPERM')
          assert.match(result.network, /^(EPERM|ENETUNREACH|ECONNREFUSED)$/)
        }
        assert.equal(result.denied.length, 6)
        for (const code of result.denied) assert.match(code, /^(EPERM|EACCES|ENOENT|EROFS)$/)
        if (process.platform !== 'win32') assert.equal(result.writeBits, 0)
        return result.sessionId
      }
      assert.fail('未收到箱内实读结果')
    } finally { await box.close() }
  }
  assert.equal(await verify(live, '原始顺序'), id)
  const reopened = openMethodPackage(store, original.revision)
  const resumed = await open(t.signal, { kind: 'execution', session, methodPackage: reopened })
  assert.equal(await verify(resumed, '原始顺序'), id)
  const next = await open(t.signal, { kind: 'execution', methodPackage: updated })
  assert.notEqual(await verify(next, '更新顺序'), id)
})
