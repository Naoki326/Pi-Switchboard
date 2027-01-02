import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { inspectWsl } from './wsl-inspect.ts'

const linux = process.platform === 'linux'
const skip = !linux && process.platform !== 'darwin' && '需要 Linux 或 macOS 原生沙盒'

// Install a fixed probe alongside a private copy of the launcher. No selectable worker in production.
async function install(t: TestContext, missingRuntime = false) {
  const base = mkdtempSync(join(import.meta.dirname, '../extension box-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = missingRuntime ? join(base, 'src') : base
  if (missingRuntime) mkdirSync(root)
  for (const file of ['extension-isolate.ts', 'extension-keeper.ts', 'extension-linux.ts', 'extension-snapshot.ts', 'extension-terminal.ts']) {
    copyFileSync(join(import.meta.dirname, '../src', file), join(root, file))
  }
  if (process.platform === 'win32') copyFileSync(join(import.meta.dirname, '../src/wsl-keeper.ts'), join(root, 'wsl-keeper.ts'))
  copyFileSync(join(import.meta.dirname, 'extension-probe.mjs'), join(root, 'extension-worker.mjs'))
  const entry = pathToFileURL(join(root, 'extension-isolate.ts')).href
  const { openExtensionIsolation } = await import(entry) as typeof import('../src/extension-isolate.ts')
  return { root, entry, openExtensionIsolation }
}

async function line(output: Readable) {
  const lines = createInterface({ input: output, signal: AbortSignal.timeout(5000) })
  try {
    for await (const data of lines) return JSON.parse(data)
    throw Error('未收到插件箱诊断')
  } finally { lines.close() }
}

test('固定 worker 由 stdin 初始化，Pi 只加载本次只读入口，不能访问宿主、网络或模型桥', { skip, timeout: 10000 }, async t => {
  const { root, openExtensionIsolation } = await install(t)
  const paths = ['second.ts', 'first.js'].map(name => join(root, name))
  writeFileSync(paths[0], `import { label } from './first.js'
    export default (pi: any) => pi.registerCommand(label, { handler() {} })`)
  writeFileSync(paths[1], `export const label = 'second'; export default pi => pi.registerCommand('first', { handler() {} })`)
  const files = ['studio.db', 'other.jsonl', 'auth.json', 'other.ts'].map(name => join(root, name))
  for (const file of files) writeFileSync(file, 'host-only')
  const connections: string[] = []
  const server = createServer(socket => { connections.push('tcp'); socket.destroy() })
  const page = createServer(socket => { connections.push('unix'); socket.destroy() })
  const sockets = mkdtempSync(join(tmpdir(), 'sb-ext-test-'))
  const socket = join(sockets, 'page.sock')
  t.after(() => { server.close(); page.close(); rmSync(sockets, { recursive: true, force: true }) })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  await once(page.listen(socket), 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  await once(connect(address.port, '127.0.0.1'), 'close')
  await once(connect(socket), 'close')
  assert.deepEqual(connections, ['tcp', 'unix'])
  const before = process.env.SB_EXTENSION_PROBE
  process.env.SB_EXTENSION_PROBE = 'only-host'
  t.after(() => {
    if (before === undefined) delete process.env.SB_EXTENSION_PROBE
    else process.env.SB_EXTENSION_PROBE = before
  })
  const box = await openExtensionIsolation(t.signal, paths)
  t.after(() => box.close())
  writeFileSync(paths[0], 'throw Error("changed")')
  box.input.write(JSON.stringify({ paths: box.paths, files: [...files, ...paths], port: address.port, socket }) + '\n')
  const proof = await line(box.output)
  assert.deepEqual(proof.errors, [])
  assert.deepEqual(proof.commands, ['second', 'first'])
  assert.deepEqual(proof.entries, box.paths)
  assert.deepEqual(readdirSync(dirname(box.paths[0])).sort(), ['first.js', 'second.ts'])
  assert.deepEqual(proof.accessible, [])
  assert.deepEqual(proof.writable, [])
  assert.deepEqual(proof.initial, [[], [], []])
  assert.equal(proof.bridge, false)
  if (linux) assert.equal(proof.pid, 1)
  else assert.equal(proof.fork, 'EPERM')
  assert.equal(proof.canary, undefined)
  assert.deepEqual(proof.network, ['EPERM', 'EPERM'])
  assert.deepEqual(connections, ['tcp', 'unix'])
  for (const file of files) assert.equal(readFileSync(file, 'utf8'), 'host-only')
  assert.equal(readFileSync(join(proof.cwd, 'marker'), 'utf8'), 'scratch')
  await box.close()
  assert.ok(!existsSync(proof.cwd))
  assert.ok(box.paths.every(path => !existsSync(path)))
})

test('拒绝链接、缺失或非绝对入口，不回传宿主私有路径，不回退裸机', { skip, timeout: 10000 }, async t => {
  const { root, openExtensionIsolation } = await install(t)
  const secret = join(root, 'private.jsonl')
  writeFileSync(secret, 'private')
  const alias = join(root, 'alias.ts')
  const hard = join(root, 'hard.ts')
  symlinkSync(secret, alias)
  linkSync(secret, hard)
  const blocked = (path: string) => assert.rejects(openExtensionIsolation(t.signal, [path]), error => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /扩展隔离不可用/)
    assert.ok(!error.message.includes(root))
    return true
  })
  for (const file of [alias, hard, 'relative.ts', join(root, 'missing.ts')]) await blocked(file)
  const worker = join(root, 'extension-worker.mjs')
  rmSync(worker)
  symlinkSync(join(import.meta.dirname, 'extension-probe.mjs'), worker)
  await blocked(join(root, 'extension-terminal.ts'))
  rmSync(worker)
  mkdirSync(worker)
  await assert.rejects(openExtensionIsolation(t.signal, []).then(box => box.close()), /扩展隔离不可用/)
})

test('派发后、监护进程启动前被改写的入口不能悄悄替换已选版本', { skip, timeout: 10000 }, async t => {
  const { root, openExtensionIsolation } = await install(t)
  const path = join(root, 'selected.ts')
  const original = 'export default () => {}'
  writeFileSync(path, original)
  const opening = openExtensionIsolation(t.signal, [path])
  writeFileSync(path, 'throw Error("replacement")')
  await opening.then(async box => {
    try { assert.equal(readFileSync(box.paths[0], 'utf8'), original) }
    finally { await box.close() }
  }, error => assert.match(error.message, /第 1 个扩展入口/))
})

test('Win32 入口和相邻依赖在 WSL 逐文件核对字节，拒绝派发后替换的依赖', { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
  const { openExtensionChannel } = await import('../src/extension-channel.ts')
  const { pinFile } = await import('../src/extension-snapshot.ts')
  const root = mkdtempSync(join(tmpdir(), '扩展 box-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const entry = join(root, '入口.ts')
  const dependency = join(root, 'label.js')
  writeFileSync(entry, `import { name } from './label.js'; export default pi => pi.registerCommand(name, { handler() {} })`)
  writeFileSync(dependency, `export const name = 'selected'`)
  const open = () => openExtensionChannel(t.signal, [{ entry: pinFile(entry), dependencies: [pinFile(dependency)] }])
  const channel = await open()
  try { assert.deepEqual(channel.commands, [{ name: 'selected' }]) }
  finally { await channel.close() }
  const opening = open()
  writeFileSync(dependency, `export const name = 'replaced'`)
  await assert.rejects(opening, /第 1 个扩展入口无法安全复制/)
})

test('本树缺失 Pi 依赖时不借用上层安装', { skip, timeout: 10000 }, async t => {
  const { openExtensionIsolation } = await install(t, true)
  await assert.rejects(openExtensionIsolation(t.signal, []).then(box => box.close()), /扩展隔离不可用/)
})

// Linux PID 1 has no view of host PIDs. Observe only this fixture's direct descendants from outside.
function childOf(parent: number) {
  const children = readFileSync(`/proc/${parent}/task/${parent}/children`, 'utf8').trim().split(/\s+/).map(Number)
  assert.equal(children.length, 1)
  assert.ok(children[0] > 1)
  return children[0]
}

async function held(output: Readable, host = process.pid) {
  const proof = await line(output)
  if (!linux) return proof
  assert.equal(proof.pid, 1)
  const keeper = childOf(host)
  return { ...proof, keeper, pid: childOf(childOf(keeper)) }
}

function alive(pid: number) {
  assert.ok(Number.isSafeInteger(pid) && pid > 1)
  try { return process.kill(pid, 0) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

test('启动时取消保留停止原因，运行中取消立即断流，重复关闭等到进程和目录都消失', { skip, timeout: 10000 }, async t => {
  const { openExtensionIsolation } = await install(t)
  const early = new AbortController()
  const opening = openExtensionIsolation(early.signal, [])
  early.abort(Error('停止加载'))
  await assert.rejects(opening, error => error === early.signal.reason)
  await assert.rejects(openExtensionIsolation(early.signal, []), error => error === early.signal.reason)
  const controller = new AbortController()
  const box = await openExtensionIsolation(controller.signal, [])
  t.after(() => box.close())
  box.input.write('{"hold":true}\n')
  const { pid, cwd } = await held(box.output)
  assert.ok(alive(pid) && existsSync(cwd))
  controller.abort()
  assert.ok(box.input.destroyed && box.output.destroyed)
  await Promise.all([box.close(), box.close()])
  assert.ok(!alive(pid) && !existsSync(cwd))
})

test('Linux 扩展自行退出或被停止，脱离进程组的子进程也随 PID 命名空间退出', { skip: !linux, timeout: 10000 }, async t => {
  const { root, openExtensionIsolation } = await install(t)
  writeFileSync(join(root, 'extension-worker.mjs'), `
    import { spawn } from 'node:child_process'
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' })
    child.unref()
    console.log(JSON.stringify({ pid: process.pid, cwd: process.cwd() }))
    process.stdin.once('data', () => process.exit(0))
  `)
  for (const exit of ['worker', 'abort']) {
    const controller = new AbortController()
    const box = await openExtensionIsolation(controller.signal, [])
    try {
      const { pid, cwd } = await held(box.output)
      const detached = childOf(pid)
      assert.ok(alive(detached))
      if (exit === 'worker') {
        box.input.write('exit')
        for (let n = 0; n < 150 && existsSync(cwd); n++) await delay(25)
      } else {
        controller.abort()
        await box.close()
      }
      assert.ok(!alive(pid) && !alive(detached) && !existsSync(cwd))
    } finally { await box.close() }
  }
})

test('监护暂停时关闭有上限，不把超时当作已回收，恢复后再清理', { skip, timeout: 12000 }, async t => {
  const { openExtensionIsolation } = await install(t)
  const box = await openExtensionIsolation(t.signal, [])
  t.after(() => box.close().catch(() => {}))
  box.input.write('{"hold":true}\n')
  const { pid, keeper, cwd } = await held(box.output)
  assert.ok(alive(keeper))
  assert.equal(Number(execFileSync('/bin/ps', ['-p', String(keeper), '-o', 'ppid='], { timeout: 1000 })), process.pid)
  const resume = () => { if (alive(keeper)) process.kill(keeper, 'SIGCONT') }
  const fallback = setTimeout(resume, 7000)
  try {
    process.kill(keeper, 'SIGSTOP')
    await assert.rejects(box.close(), /回收未能确认/)
    assert.ok(box.input.destroyed && box.output.destroyed)
    assert.ok(alive(pid) && existsSync(cwd))
    await assert.rejects(box.close(), /回收未能确认/)
  } finally {
    clearTimeout(fallback)
    resume()
    await box.close().catch(() => {})
    for (let n = 0; n < 150 && (alive(pid) || existsSync(cwd)); n++) await delay(25)
    assert.ok(!alive(pid) && !existsSync(cwd))
  }
})

test('强杀宿主后，守护独立回收不响应输入流关闭的插件', { skip: process.platform !== 'win32' && skip, timeout: 10000 }, async t => {
  const { entry, root } = await install(t)
  const host = spawn(process.execPath, ['--input-type=module', '-e', `
    import { openExtensionIsolation } from ${JSON.stringify(entry)}
    const box = await openExtensionIsolation(new AbortController().signal, [])
    box.output.pipe(process.stdout)
    box.input.write('{"hold":true}\\n')
  `], { cwd: root, env: {}, timeout: 8000, killSignal: 'SIGKILL' })
  t.after(() => { if (host.exitCode === null && !host.signalCode) host.kill('SIGKILL') })
  const { pid, cwd } = await held(host.stdout, host.pid!)
  const windows = process.platform === 'win32'
  // PID 1 belongs to the plugin namespace, not the Windows host.
  if (windows) assert.equal(pid, 1)
  const inspect = () => {
    if (!windows) return { running: alive(pid), exists: existsSync(cwd) }
    const { pids, exists } = inspectWsl(dirname(cwd))
    return { running: pids.length > 0, exists }
  }
  assert.deepEqual(inspect(), { running: true, exists: true })
  const exit = once(host, 'exit')
  assert.ok(host.kill('SIGKILL'))
  assert.deepEqual(await exit, [null, 'SIGKILL'])
  await t.waitFor(() => assert.deepEqual(inspect(), { running: false, exists: false }), { timeout: 5000 })
})
