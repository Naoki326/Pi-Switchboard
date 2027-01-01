import assert from 'node:assert/strict'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'

const skip = process.platform !== 'darwin' && '需要 macOS 原生沙盒'

// Install a fixed probe alongside a private copy of the launcher. No selectable worker in production.
async function install(t: TestContext) {
  const root = mkdtempSync(join(import.meta.dirname, 'extension box-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const file of ['extension-isolate.ts', 'extension-keeper.ts', 'extension-terminal.ts']) {
    copyFileSync(join(import.meta.dirname, '../src', file), join(root, file))
  }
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
  writeFileSync(paths[0], `export default (pi: any) => pi.registerCommand('second', { handler() {} })`)
  writeFileSync(paths[1], `export default pi => pi.registerCommand('first', { handler() {} })`)
  const files = ['studio.db', 'other.jsonl', 'auth.json', 'other.ts'].map(name => join(root, name))
  for (const file of files) writeFileSync(file, 'host-only')
  const connections: string[] = []
  const server = createServer(socket => { connections.push('tcp'); socket.destroy() })
  t.after(() => { server.close() })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const box = await openExtensionIsolation(t.signal, paths)
  t.after(() => box.close())
  writeFileSync(paths[0], 'throw Error("changed")')
  box.input.write(JSON.stringify({ paths: box.paths, files: [...files, ...paths], port: address.port }) + '\n')
  const proof = await line(box.output)
  assert.deepEqual(proof.errors, [])
  assert.deepEqual(proof.commands, ['second', 'first'])
  assert.deepEqual(proof.entries, box.paths)
  assert.deepEqual(proof.accessible, [])
  assert.deepEqual(proof.writable, [])
  assert.deepEqual(proof.initial, [[], [], []])
  assert.equal(proof.bridge, false)
  assert.equal(proof.fork, 'EPERM')
  assert.equal(proof.network, 'EPERM')
  assert.deepEqual(connections, [])
  for (const file of files) assert.equal(readFileSync(file, 'utf8'), 'host-only')
  assert.equal(readFileSync(join(proof.cwd, 'marker'), 'utf8'), 'scratch')
  await box.close()
  assert.ok(!existsSync(proof.cwd))
  assert.ok(box.paths.every(path => !existsSync(path)))
})
