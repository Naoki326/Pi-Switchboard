import assert from 'node:assert/strict'
import child from 'node:child_process'
import { existsSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'

const release = new URL(import.meta.url).searchParams.get('release')
if (release) {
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
    if (url instanceof URL && url.pathname.endsWith('/development.ts')) {
      const hook = new URL(import.meta.url)
      hook.searchParams.set('release', join(process.env.SWITCHBOARD_DIR, 'release-keeper'))
      options = { ...options, execArgv: ['--import', hook.href] }
    }
    return fork.call(this, url, args, options)
  }
  syncBuiltinESMExports()
}
