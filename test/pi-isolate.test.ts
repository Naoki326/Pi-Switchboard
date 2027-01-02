import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { openPiIsolation as openTrial, type PiExecutionBox } from '../src/pi-isolate.ts'
import { trialRpc } from '../src/pi-rpc.ts'

const skip = !['darwin', 'linux', 'win32'].includes(process.platform)
const app = join(import.meta.dirname, '..')
const agent = 'node_modules/@earendil-works/pi-coding-agent'

// Install a diagnostic extension instead of exposing a caller-selectable extension in production.
function install(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sb trial-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  mkdirSync(join(root, 'src'))
  for (const file of ['src/pi-isolate.ts', 'src/pi-keeper.ts', 'src/macos-sandbox-members.ts',
    `${agent}/package.json`, `${agent}/dist/bundle`, 'node_modules/jiti']) {
    cpSync(join(app, file), join(root, file), { recursive: true })
  }
  if (process.platform === 'win32') {
    writeFileSync(join(root, 'src/windows-sandbox.ts'), `export { runWindows } from '${pathToFileURL(join(app, 'src/windows-sandbox.ts'))}'`)
  }
  writeFileSync(join(root, 'src/pi-launch.ts'), `export function piArgs(bridge) {
    return ['--mode', 'rpc', '--offline', '--no-session', '--no-approve', '--no-context-files',
      '--no-extensions', '--no-mcp', '--no-prompt-templates', '--no-skills', '--no-themes', '--no-tools', '-e', bridge]
  }`)
  cpSync(join(app, 'test/pi-probe.mjs'), join(root, 'src/pi-bridge.mjs'))
  const entry = pathToFileURL(join(root, 'src/pi-isolate.ts')).href
  return { root, entry, load: async () => await import(entry) as typeof import('../src/pi-isolate.ts') }
}

// The same inner PID can be alive in several independent namespaces.
function hostPid(pid: number, cwd: string) {
  if (process.platform !== 'linux') return pid
  for (const id of readdirSync('/proc').filter(id => /^\d+$/.test(id))) {
    try {
      if (readlinkSync(`/proc/${id}/cwd`) !== cwd) continue
      const status = readFileSync(`/proc/${id}/status`, 'utf8')
      const ids = status.match(/^NSpid:\s+(.+)$/m)?.[1].split(/\s+/)
      if (ids && ids.length > 1 && Number(ids.at(-1)) === pid) return Number(id)
    } catch { /* unrelated processes can exit during the scan */ }
  }
  assert.fail(`没有找到 ${cwd} 内的写者 ${pid}`)
}

async function line(stream: Readable) {
  const lines = createInterface({ input: stream, signal: AbortSignal.timeout(6500) })
  try {
    for await (const data of lines) {
      const message = JSON.parse(data)
      if (message.cwd && message.pid) {
        message.pid = hostPid(message.pid, message.cwd)
        if (message.writer) message.writer = hostPid(message.writer, message.cwd)
      }
      return message
    }
    throw Error('未收到回复就断开')
  } finally { lines.close() }
}

test('独立临时目录启动原生无工具 Pi，标准 RPC 与双向专用通道分离', { skip, timeout: 10000 }, async t => {
  const { load } = install(t)
  const { openPiIsolation } = await load()
  const box = await openPiIsolation(t.signal)
  t.after(() => box.close())
  box.input.write('{"type":"get_state","id":"check"}\n')
  box.bridge.write('{"nonce":"trial-only"}\n')
  const [response, proof] = await Promise.all([line(box.output), line(box.bridge)])
  assert.equal(response.command, 'get_state')
  assert.equal(response.id, 'check')
  assert.equal(response.success, true)
  assert.equal(proof.nonce, 'trial-only')
  assert.equal(proof.version, '1.11.0')
  assert.equal(proof.stream, 'function')
  assert.deepEqual(proof.tools, [])
  assert.deepEqual(proof.files, [])
  assert.ok(existsSync(proof.cwd))
  await box.close()
  assert.ok(!existsSync(proof.cwd))
})

async function executionFixture(t: TestContext) {
  const { root, load } = install(t)
  cpSync(join(app, 'src/pi-launch.ts'), join(root, 'src/pi-launch.ts'))
  writeFileSync(join(root, 'src/pi-bridge.mjs'), `
    import { Socket } from 'node:net'
    import { chmodSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
    export default function (pi) {
      const bridge = new Socket({ fd: 5, readable: true, writable: true })
      pi.registerProvider('switchboard', {
        apiKey: 'local-placeholder', api: 'test', baseUrl: 'http://unused.invalid',
        models: ['execution', 'trial'].map(id => ({ id, name: id, reasoning: false, input: ['text', 'image'],
          contextWindow: 128000, maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
        streamSimple(model, context) {
          bridge.write(JSON.stringify(context.messages.findLast(m => m.role === 'user')) + '\\n')
          throw Error('禁止模型请求')
        },
      })
      pi.on('session_start', () => {
        let method
        const index = process.argv.indexOf('--skill')
        if (index !== -1) {
          const file = process.argv[index + 1]
          method = { file, content: readFileSync(file, 'utf8') }
          try { chmodSync(file, 0o600) } catch (e) { method.chmod = e.code }
          try { writeFileSync(file, 'changed') } catch (e) { method.write = e.code }
        }
        bridge.write(JSON.stringify({ pid: process.pid, cwd: process.cwd(), files: readdirSync('.'), method }) + '\\n')
      })
    }`)
  const { openPiIsolation } = await load()
  return async (options: Omit<PiExecutionBox, 'kind'> = {}) => {
    const box = await openPiIsolation(t.signal, { kind: 'execution', ...options })
    t.after(() => box.close())
    const proof = await line(box.bridge)
    const lines = createInterface({ input: box.output, signal: t.signal })[Symbol.asyncIterator]()
    async function rpc(type: string, fields = {}) {
      box.input.write(JSON.stringify({ type, ...fields }) + '\n')
      for (;;) {
        const { value, done } = await lines.next()
        assert.ok(!done, 'RPC 提前断开')
        const response = JSON.parse(value)
        if (response.type !== 'response') continue
        assert.equal(response.command, type)
        assert.equal(response.success, true)
        return response.data
      }
    }
    return { box, proof, state: await rpc('get_state'), rpc }
  }
}

test('新执行使用本次独立的原生会话文件，空工作目录，关闭后写者退出', { skip, timeout: 12000 }, async t => {
  const open = await executionFixture(t)
  const first = await open()
  assert.equal(first.state.model.id, 'execution')
  assert.deepEqual(first.proof.files, [])
  assert.ok(first.state.sessionFile.startsWith(dirname(first.proof.cwd) + sep))
  assert.ok(!first.state.sessionFile.startsWith(first.proof.cwd + sep))
  const second = await open()
  assert.notEqual(second.state.sessionId, first.state.sessionId)
  assert.notEqual(dirname(second.state.sessionFile), dirname(first.state.sessionFile))
  await first.box.close()
  assert.ok(!alive(first.proof.pid) && !existsSync(dirname(first.proof.cwd)))
  assert.ok(alive(second.proof.pid))
})

test('同一原生会话的两个选枝只读到各自输入，追加只落本次私有文件', { skip, timeout: 12000 }, async t => {
  const open = await executionFixture(t)
  const timestamp = '2026-12-31T00:00:00.000Z'
  const header = { type: 'session', version: 3, id: '019fffff-2222-7000-abcd-000000000001', timestamp }
  const source = { ...header, cwd: '/original/project', parentSession: '/original/other.jsonl' }
  const root = { type: 'message', id: '00000001', parentId: null, timestamp,
    message: { role: 'user', content: '开始核对', timestamp: Date.parse(timestamp) } }
  const order = { type: 'custom', customType: 'example', data: '订单', id: '00000002', parentId: root.id, timestamp }
  const price = { ...order, data: '报价', id: '00000003' }
  const branch = (leaf: typeof order) => [source, root, leaf].map(row => JSON.stringify(row)).join('\n') + '\n'
  const a = await open({ session: branch(order) })
  const b = await open({ session: branch(price) })
  for (const [execution, leaf] of [[a, order], [b, price]] as const) {
    assert.equal(execution.state.sessionId, header.id)
    assert.deepEqual(execution.proof.files, [])
    const snapshot = await execution.rpc('get_entries')
    assert.deepEqual(snapshot.entries.slice(0, 2), [root, leaf])
    assert.equal(snapshot.leafId, snapshot.entries.at(-1).id)
    const saved = readFileSync(execution.state.sessionFile, 'utf8').split('\n')
    assert.deepEqual(JSON.parse(saved[0]), { ...header, cwd: execution.proof.cwd })
    assert.equal(saved[2], JSON.stringify(leaf))
  }
  const untouched = readFileSync(b.state.sessionFile, 'utf8')
  await a.rpc('set_session_name', { name: '订单复核' })
  const { entries, leafId } = await a.rpc('get_entries')
  assert.equal(entries.at(-1).name, '订单复核')
  assert.equal(entries.at(-1).id, leafId)
  const saved = readFileSync(a.state.sessionFile, 'utf8').trimEnd().split('\n')
  assert.deepEqual(saved.slice(1).map(row => JSON.parse(row)), entries)
  assert.ok(!JSON.stringify(entries).includes('报价'))
  await a.box.close()
  assert.ok(!existsSync(a.state.sessionFile))
  assert.equal(readFileSync(b.state.sessionFile, 'utf8'), untouched)
  assert.ok(!untouched.includes('订单'))
})

test('订单和报价交替续写 20 次，回收后不留原生写者或跨题条目', { skip, timeout: process.platform === 'win32' ? 60000 : 30000 }, async t => {
  const open = await executionFixture(t)
  const topics = ['订单', '报价'].map(name => {
    const header = { type: 'session', version: 3, id: crypto.randomUUID(), timestamp: new Date().toISOString(), cwd: '/original' }
    return { name, id: header.id, session: JSON.stringify(header) + '\n', history: [] as string[] }
  })
  for (let i = 0; i < 20; i++) {
    const topic = topics[i % 2]
    const { box, proof, state, rpc } = await open({ session: topic.session })
    assert.equal(state.sessionId, topic.id)
    const name = `${topic.name}-${i}`
    await rpc('set_session_name', { name })
    topic.history.push(name)
    const { entries, leafId } = await rpc('get_entries')
    const names = entries.filter((e: { type: string }) => e.type === 'session_info')
    assert.deepEqual(names.map((e: { name: string }) => e.name), topic.history)
    assert.equal(entries.at(-1).id, leafId)
    const snapshot = readFileSync(state.sessionFile, 'utf8')
    assert.deepEqual(snapshot.trimEnd().split('\n').slice(1).map(row => JSON.parse(row)), entries)
    await box.close()
    assert.ok(!alive(proof.pid) && !existsSync(dirname(proof.cwd)))
    topic.session = snapshot
  }
})

test('执行箱拒绝混入同级分支或损坏的 JSONL，不能按最近一条打开', { skip, timeout: 10000 }, async t => {
  const open = await executionFixture(t)
  const timestamp = '2026-12-31T00:00:00.000Z'
  const header = { type: 'session', version: 3, id: '019fffff-2222-7000-abcd-000000000001', timestamp, cwd: '/work' }
  const order = { type: 'custom', customType: 'example', data: '订单', id: '00000001', parentId: null, timestamp }
  const price = { ...order, data: '报价', id: '00000002' }
  const tree = [header, order, price].map(row => JSON.stringify(row)).join('\n') + '\n'
  await assert.rejects(open({ session: tree }), /Pi 会话.*单枝/)
  await assert.rejects(open({ session: JSON.stringify(header) + '\n{private' }), /Pi 会话.*单枝/)
  await assert.rejects(open({ session: '/original/other.jsonl' }), /Pi 会话/)
  await assert.rejects(open({ skill: { name: '../work', content: '未选方法' } }), /方法名称无效/)
})

test('启动只传会话和方法副本，不序列化派发对象上的其余宿主配置', { skip, timeout: 10000 }, async t => {
  const open = await executionFixture(t)
  const hostOnly = { toJSON() { throw Error('宿主配置不应过管道') } }
  const content = '---\nname: test\ndescription: 仅本次使用\ndisable-model-invocation: true\n---\n检查。'
  const dispatch = { hostOnly, skill: { name: 'test', content, hostOnly } }
  const { proof } = await open(dispatch)
  assert.equal(proof.method.content, content)
})

test('原生 Pi 只发现本次指定的手动方法，箱内不能改权限或覆盖原件', { skip, timeout: 10000 }, async t => {
  const open = await executionFixture(t)
  const content = '---\nname: check-order\ndescription: 核对订单\ndisable-model-invocation: true\n---\n逐条核对。\n'
  const { box, proof, rpc } = await open({ skill: { name: 'check-order', content } })
  const { commands } = await rpc('get_commands')
  assert.deepEqual(commands.map((c: { name: string }) => c.name), ['skill:check-order'])
  assert.equal(commands[0].source, 'skill')
  assert.deepEqual(proof.files, [])
  assert.equal(proof.method.content, content)
  assert.equal(proof.method.chmod, process.platform === 'linux' ? 'EROFS' : 'EPERM')
  assert.ok(['EACCES', 'EPERM', 'EROFS'].includes(proof.method.write))
  assert.equal(readFileSync(proof.method.file, 'utf8'), content)
  await rpc('prompt', { message: '/skill:check-order 今日订单' })
  const user = await line(box.bridge)
  assert.match(user.content[0].text, /<skill name="check-order"[\s\S]*逐条核对。\n<\/skill>\n\n今日订单$/)
  await box.close()
  assert.ok(!existsSync(proof.method.file))
})

test('隔离执行的原生输入把已校验的 PNG 原样交给桥，不替换成缺图提示', { skip, timeout: 10000 }, async t => {
  const open = await executionFixture(t)
  const { box, rpc } = await open()
  const image = { type: 'image', mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }
  await rpc('prompt', { message: '核对截图', images: [image] })
  const user = await line(box.bridge)
  assert.deepEqual(user.content, [{ type: 'text', text: '核对截图' }, image])
})

test('同环境的普通子进程不能冒充桥、读宿主或邻居、改运行时、连接回环或浏览器', { skip, timeout: 10000 }, async t => {
  const { load, root } = install(t)
  const { openPiIsolation } = await load()
  const files = ['studio.db', 'neighbor', 'auth.json', 'src/host.ts', 'node_modules/other'].map(name => join(root, name))
  for (const file of files) writeFileSync(file, 'host-only')
  const connections: string[] = []
  const page = process.platform === 'win32' ? '\\\\.\\pipe\\sb-' + crypto.randomUUID() : join(root, 'page.sock')
  const tcp = createServer(socket => { connections.push('tcp'); socket.destroy() })
  const unix = createServer(socket => { connections.push('page'); socket.destroy() })
  t.after(() => { tcp.close(); unix.close() })
  await Promise.all([once(tcp.listen(0, '127.0.0.1'), 'listening'), once(unix.listen(page), 'listening')])
  const address = tcp.address()
  assert.ok(address && typeof address === 'object')
  const old = process.env.SB_PI_TEST_SECRET
  process.env.SB_PI_TEST_SECRET = 'host-only'
  t.after(() => {
    if (old === undefined) delete process.env.SB_PI_TEST_SECRET
    else process.env.SB_PI_TEST_SECRET = old
  })
  const box = await openPiIsolation(t.signal)
  t.after(() => box.close())
  box.bridge.write(JSON.stringify({ probe: { files, port: address.port, page } }) + '\n')
  const { tool, pid, cwd, socket } = await line(box.bridge)
  assert.equal(socket, true)
  assert.ok(tool && tool.pid !== pid)
  assert.equal(tool.cwd, cwd)
  assert.equal(tool.local, 'in-box')
  assert.equal(tool.secret, undefined)
  assert.deepEqual(tool.accessible, [])
  assert.deepEqual(tool.writable, [])
  assert.deepEqual(tool.inherited, [])
  if (process.platform === 'linux') {
    assert.match(tool.network[0], /^(ENETUNREACH|ECONNREFUSED)$/)
    assert.equal(tool.network[1], 'ENOENT')
  } else if (process.platform === 'win32') {
    for (const denial of tool.network) assert.match(denial, /^(EACCES|EPERM|ENOENT|ETIMEDOUT)$/)
  } else assert.deepEqual(tool.network, ['EPERM', 'EPERM'])
  assert.deepEqual(connections, [])
  for (const file of files) assert.equal(readFileSync(file, 'utf8'), 'host-only')
})

test('扩展换成链接或运行时缺少加载器，启动失败而不改用宿主 Pi', { skip, timeout: 10000 }, async t => {
  const { root, load } = install(t)
  const { openPiIsolation } = await load()
  const extension = join(root, 'src/pi-bridge.mjs')
  rmSync(extension)
  symlinkSync(join(app, 'test/pi-probe.mjs'), extension)
  await assert.rejects(openPiIsolation(t.signal), /Pi 隔离不可用.*链接/)
  rmSync(extension)
  cpSync(join(app, 'test/pi-probe.mjs'), extension)
  rmSync(join(root, 'node_modules/jiti/lib/jiti.cjs'))
  await assert.rejects(openPiIsolation(t.signal).then(async box => box.close()), /Pi 隔离不可用/)
})

test('真实试单桥收到原文一次，同一个 Pi 的普通命令不能抢先发送同一帧', { skip: skip || process.platform === 'win32' && '仅验证 POSIX bash 的 /dev/fd', timeout: 10000 }, async t => {
  const box = await openTrial(t.signal)
  t.after(() => box.close())
  let frames = ''
  box.bridge.on('data', chunk => { frames += chunk })
  // Only the test drives the CLI's bash command. The production host never forwards arbitrary RPC.
  const request = { type: 'trial', question: 'same-question' }
  const command = `printf 'ordinary\\n'
    if printf '%s\\n' '${JSON.stringify(request)}' >&5; then exit 71; fi
    if printf '%s\\n' '${JSON.stringify(request)}' >/dev/fd/5; then exit 72; fi
    printf 'denied\\n'`
  box.input.write(JSON.stringify({ type: 'bash', id: 'ordinary', excludeFromContext: true, command }) + '\n')
  const lines = createInterface({ input: box.output, signal: AbortSignal.timeout(3000) })
  let result
  for await (const line of lines) {
    const event = JSON.parse(line)
    if (event.type === 'response' && event.id === 'ordinary') { result = event.data; break }
  }
  assert.equal(result?.exitCode, 0)
  assert.match(result.output, /ordinary[\s\S]*denied/)
  assert.equal(frames, '')
  box.output.resume()
  const accepted = Error('已到达试单出口，停止探针')
  let calls = 0
  await assert.rejects(trialRpc(async () => box, request.question, AbortSignal.timeout(4000), async function* () {
    calls++
    throw accepted
  }), error => error === accepted)
  assert.equal(calls, 1)
  assert.deepEqual(frames.trim().split('\n').map(value => JSON.parse(value)), [request])
})

function alive(pid: number) {
  assert.ok(Number.isSafeInteger(pid) && pid > 1)
  try { return process.kill(pid, 0) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

async function until(check: () => boolean) {
  for (let i = 0; i < 150; i++) {
    if (check()) return
    await delay(25)
  }
  assert.fail('未在时限内观察到预期状态')
}

test('取消派发立即断开桥，重复关闭后 Pi 和另起进程组的写者都已回收', { skip, timeout: 10000 }, async t => {
  const { load } = install(t)
  const { openPiIsolation } = await load()
  const controller = new AbortController()
  const box = await openPiIsolation(controller.signal)
  t.after(() => box.close())
  box.bridge.write('{"writer":true}\n')
  const { cwd, pid, writer } = await line(box.bridge)
  assert.ok(alive(pid) && alive(writer))
  await until(() => existsSync(join(cwd, 'heartbeat')))
  controller.abort()
  assert.ok(box.input.destroyed && box.bridge.destroyed)
  assert.equal(box.bridge.write('late'), false)
  await Promise.all([box.close(), box.close(), box.exited])
  assert.ok(!alive(pid) && !alive(writer))
  assert.ok(!existsSync(cwd))
})

test('Win32 主进程异常退出保留退出码，Job 回收另起进程组的写者', { skip: process.platform !== 'win32', timeout: 10000 }, async t => {
  const { load } = install(t)
  const { openPiIsolation } = await load()
  const box = await openPiIsolation(t.signal)
  t.after(() => box.close())
  box.bridge.write('{"writer":true}\n')
  const { cwd, pid, writer } = await line(box.bridge)
  await until(() => existsSync(join(cwd, 'heartbeat')))
  assert.ok(alive(pid) && alive(writer))
  box.bridge.write('{"crash":true}\n')
  assert.equal(await box.exited, 47)
  assert.ok(!alive(pid) && !alive(writer) && !existsSync(cwd))
})

test('强杀测试宿主后，独立守护回收原生 Pi 和脱离进程组的旧写者，新派发不受影响', { skip, timeout: 12000 }, async t => {
  const { entry, load, root } = install(t)
  const { openPiIsolation } = await load()
  const next = await openPiIsolation(t.signal)
  t.after(() => next.close())
  next.bridge.write('{"nonce":"new"}\n')
  const current = await line(next.bridge)
  const marker = join(current.cwd, 'new')
  writeFileSync(marker, 'new dispatch')
  const host = spawn(process.execPath, ['--input-type=module', '-e', `
    import { openPiIsolation } from ${JSON.stringify(entry)}
    const box = await openPiIsolation(new AbortController().signal)
    box.bridge.pipe(process.stdout)
    box.bridge.write(JSON.stringify({ writer: true, other: process.argv[1] }) + '\\n')
  `, marker], { env: {}, cwd: root, timeout: 8000, killSignal: 'SIGKILL' })
  t.after(() => { if (host.exitCode === null && !host.signalCode) host.kill('SIGKILL') })
  const { cwd, pid, writer } = await line(host.stdout)
  assert.notEqual(cwd, current.cwd)
  assert.ok(alive(pid) && alive(writer))
  const heartbeat = join(cwd, 'heartbeat')
  await until(() => existsSync(heartbeat))
  const first = readFileSync(heartbeat, 'utf8')
  await until(() => readFileSync(heartbeat, 'utf8') !== first)
  assert.equal(readFileSync(marker, 'utf8'), 'new dispatch')
  const lost = once(host, 'exit')
  assert.ok(host.kill('SIGKILL'))
  assert.deepEqual(await lost, [null, 'SIGKILL'])
  await until(() => !alive(pid) && !alive(writer) && !existsSync(cwd))
  assert.equal(readFileSync(marker, 'utf8'), 'new dispatch')
  next.bridge.write('{"nonce":"still-active"}\n')
  assert.equal((await line(next.bridge)).nonce, 'still-active')
})

test('握手期间取消保留原始原因，未启动时不留派发', { skip, timeout: 10000 }, async t => {
  const { load } = install(t)
  const { openPiIsolation } = await load()
  const controller = new AbortController()
  const opening = openPiIsolation(controller.signal)
  controller.abort(Error('停止试单'))
  await assert.rejects(opening, error => error === controller.signal.reason)
  await assert.rejects(openPiIsolation(controller.signal), error => error === controller.signal.reason)
})

function parent(pid: number) {
  assert.ok(alive(pid))
  return Number(execFileSync('/bin/ps', ['-p', String(pid), '-o', 'ppid='], { timeout: 1000 }))
}

test('回收进程停滞时限时报告未确认，不删除或复用旧副本', { skip: process.platform !== 'darwin', timeout: 12000 }, async t => {
  const { load } = install(t)
  const { openPiIsolation } = await load()
  const box = await openPiIsolation(t.signal)
  box.bridge.write('{}\n')
  const { cwd, pid } = await line(box.bridge)
  const waiter = parent(pid)
  const supervisor = parent(waiter)
  assert.equal(parent(parent(supervisor)), process.pid)
  const root = dirname(cwd)
  assert.match(basename(root), /^sb-pi-[a-zA-Z0-9]{6}$/)
  const resume = () => {
    if (alive(supervisor)) process.kill(supervisor, 'SIGCONT')
    if (alive(pid)) process.kill(pid, 'SIGCONT')
  }
  const fallback = setTimeout(resume, 6000)
  try {
    process.kill(supervisor, 'SIGSTOP')
    process.kill(pid, 'SIGSTOP')
    await assert.rejects(box.close(), /回收未能确认/)
    assert.ok(box.output.destroyed, '失联的旧进程不能继续持有宿主读端')
    assert.ok(existsSync(cwd))
    const other = await openPiIsolation(t.signal)
    try {
      other.bridge.write('{}\n')
      assert.notEqual((await line(other.bridge)).cwd, cwd)
    } finally { await other.close() }
  } finally {
    clearTimeout(fallback)
    resume()
    await box.close().catch(() => {})
    await until(() => !alive(pid) && !alive(waiter) && !alive(supervisor))
    rmSync(root, { recursive: true, force: true })
  }
})

test('守护本身停滞，调用方关闭也有独立上限且不能把超时当作回收成功', { skip: process.platform !== 'darwin', timeout: 14000 }, async t => {
  const { load } = install(t)
  const { openPiIsolation } = await load()
  const box = await openPiIsolation(t.signal)
  box.bridge.write('{}\n')
  const { cwd, pid } = await line(box.bridge)
  const keeper = parent(parent(parent(pid)))
  assert.equal(parent(keeper), process.pid)
  const resume = () => { if (alive(keeper)) process.kill(keeper, 'SIGCONT') }
  const fallback = setTimeout(resume, 7500)
  try {
    process.kill(keeper, 'SIGSTOP')
    await assert.rejects(box.close(), /回收未能确认/)
    assert.ok(box.bridge.destroyed && box.input.destroyed)
    assert.equal(await box.exited, null)
    await assert.rejects(box.close(), /回收未能确认/)
  } finally {
    clearTimeout(fallback)
    resume()
    await until(() => !alive(keeper) && !alive(pid) && !existsSync(cwd))
  }
})
