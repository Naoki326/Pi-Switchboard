import assert from 'node:assert/strict'
import child from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'

const params = new URL(import.meta.url).searchParams
const release = params.get('release')
const record = params.get('record')
if (record) {
  assert.ok(process.argv[1].endsWith('/pi-keeper.ts'))
  const spawn = child.spawn
  child.spawn = function (file, args, options) {
    const proc = spawn.call(this, file, args, options)
    const index = args.indexOf('--session')
    if (file === '/usr/bin/sandbox-exec' && index >= 0) writeFileSync(record, args[index + 1])
    return proc
  }
  syncBuiltinESMExports()
} else if (release) {
  assert.ok(process.argv[1].endsWith('/development.ts'))
  process.prependOnceListener('disconnect', () => {
    const end = Date.now() + 15000
    const wait = new Int32Array(new SharedArrayBuffer(4))
    while (!existsSync(release) && Date.now() < end) Atomics.wait(wait, 0, 0, 40)
  })
} else {
  assert.equal(process.env.SWITCHBOARD_LAB, '1')
  const fork = child.fork
  child.fork = function (url, args, options) {
    if (url instanceof URL && (url.pathname.endsWith('/development.ts') || url.pathname.endsWith('/pi-keeper.ts'))) {
      const hook = new URL(import.meta.url)
      if (url.pathname.endsWith('/pi-keeper.ts')) hook.searchParams.set('record', join(process.env.SWITCHBOARD_DIR, 'pi-session'))
      else hook.searchParams.set('release', join(process.env.SWITCHBOARD_DIR, 'release-keeper'))
      options = { ...options, execArgv: ['--import', hook.href] }
    }
    return fork.call(this, url, args, options)
  }
  syncBuiltinESMExports()
}
