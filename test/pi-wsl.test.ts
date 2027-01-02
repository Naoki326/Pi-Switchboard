import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { rmSync } from 'node:fs'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { temporaryRoot } from './fixture.ts'

import { inspectWsl as inspect } from './wsl-inspect.ts'

test('Windows 工作台失联后，WSL 里的 Pi 写者和本次临时工作目录一并回收', {
  skip: process.platform !== 'win32', timeout: 20000,
}, async t => {
  const dir = temporaryRoot('wsl-method-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const host = spawn(process.execPath, ['--input-type=module', '-e', `
    import { pinMethodPackage } from './src/method-package.ts'
    import { openPiIsolation } from './src/pi-isolate.ts'
    import { dirname } from 'node:path/posix'
    const methodPackage = pinMethodPackage(process.argv[1], { kind: 'single', source: 'test', version: '1',
      markdown: '---\\nname: verify\\ndescription: 核对\\n---\\n核对原件' })
    const box = await openPiIsolation(new AbortController().signal, { kind: 'execution', methodPackage })
    console.log(dirname(box.method.root))
  `, dir], { stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => { if (host.exitCode === null && !host.signalCode) host.kill() })
  const lines = createInterface({ input: host.stdout })
  const { value: root } = await lines[Symbol.asyncIterator]().next()
  assert.ok(root, '未收到 WSL 隔离目录')
  assert.match(root, /^\/tmp\/sb-pi-\w+$/)
  const before = inspect(root)
  assert.ok(before.exists && before.pids.length > 0)
  const exited = once(host, 'exit')
  assert.ok(host.kill('SIGKILL'))
  await exited
  await t.waitFor(() => assert.deepEqual(inspect(root), { pids: [], exists: false }), { timeout: 10000 })
})
