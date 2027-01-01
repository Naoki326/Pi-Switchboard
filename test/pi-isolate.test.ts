import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'

const skip = process.platform !== 'darwin' && '需要 macOS 原生沙盒'
const app = join(import.meta.dirname, '..')
const agent = 'node_modules/@earendil-works/pi-coding-agent'

// Install a diagnostic extension instead of exposing a caller-selectable extension in production.
function install(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sb trial-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  for (const file of ['src/pi-isolate.ts', 'src/pi-keeper.ts', 'src/macos-sandbox-members.ts',
    `${agent}/package.json`, `${agent}/dist/bundle`, 'node_modules/jiti']) {
    cpSync(join(app, file), join(root, file), { recursive: true })
  }
  writeFileSync(join(root, 'src/pi-launch.ts'), `export function piArgs(bridge) {
    return ['--mode', 'rpc', '--offline', '--no-session', '--no-approve', '--no-context-files',
      '--no-extensions', '--no-mcp', '--no-prompt-templates', '--no-skills', '--no-themes', '--no-tools', '-e', bridge]
  }`)
  cpSync(join(app, 'test/pi-probe.mjs'), join(root, 'src/pi-bridge.mjs'))
  const entry = pathToFileURL(join(root, 'src/pi-isolate.ts')).href
  return { root, entry, load: async () => await import(entry) as typeof import('../src/pi-isolate.ts') }
}

async function line(stream: Readable) {
  const lines = createInterface({ input: stream, signal: AbortSignal.timeout(4000) })
  try {
    for await (const data of lines) return JSON.parse(data)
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

test('同环境的普通子进程不能冒充桥、读宿主或邻居、改运行时、连接回环或浏览器', { skip, timeout: 10000 }, async t => {
  const { load, root } = install(t)
  const { openPiIsolation } = await load()
  const files = ['studio.db', 'neighbor', 'auth.json', 'src/host.ts', 'node_modules/other'].map(name => join(root, name))
  for (const file of files) writeFileSync(file, 'host-only')
  const connections: string[] = []
  const page = join(root, 'page.sock')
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
  assert.deepEqual(tool.network, ['EPERM', 'EPERM'])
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
