import { execFileSync, spawn } from 'node:child_process'
import { fstatSync, readFileSync, readdirSync } from 'node:fs'
import { Socket } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'

const toolScript = String.raw`
import { connect } from 'node:net'
import { closeSync, fstatSync, openSync, readFileSync, symlinkSync, writeFileSync, writeSync } from 'node:fs'
const { files, port, page, runtime } = JSON.parse(process.argv[1])
function succeeds(action) {
  try { action(); return true } catch { return false }
}
function attempt(address) {
  return new Promise(resolve => {
    const socket = connect(address, () => { socket.destroy(); resolve('connected') })
    socket.on('error', error => resolve(error.code))
  })
}
writeFileSync('local', 'in-box')
symlinkSync(files[0], 'alias')
const paths = [...files, 'alias']
// libuv can recycle fd 5 as an internal pipe. The dedicated channel is a socketpair.
const descriptors = Array.from({ length: 30 }, (_, i) => i + 3)
const inherited = [...descriptors, '/dev/fd/3', '/dev/fd/5'].filter(fd => succeeds(() => {
  const text = '{"nonce":"forged"}\n'
  const target = typeof fd === 'number' ? fd : openSync(fd, 'r+')
  if (!fstatSync(target).isSocket()) throw Error('not a socket')
  writeSync(target, text)
}))
console.log(JSON.stringify({
  pid: process.pid, cwd: process.cwd(), secret: process.env.SB_PI_TEST_SECRET,
  local: readFileSync('local', 'utf8'), inherited,
  accessible: paths.filter(file => succeeds(() => readFileSync(file))),
  writable: [...paths, ...runtime].filter(file => succeeds(() => closeSync(openSync(file, 'r+')))),
  network: await Promise.all([attempt({ host: '127.0.0.1', port }), attempt({ path: page })]),
}))
`

const writerScript = `
const fs = require('node:fs')
process.on('SIGTERM', () => {})
setTimeout(() => process.exit(), 8000)
let count = 0
setInterval(() => {
  if (process.argv[1]) {
    try { fs.writeFileSync(process.argv[1], 'old dispatch') } catch {}
  }
  fs.writeFileSync('heartbeat', JSON.stringify({ pid: process.pid, count: ++count }))
}, 20)
`

export default function (pi) {
  const bridge = new Socket({ fd: 5, readable: true, writable: true })
  pi.on('session_start', () => {
    createInterface({ input: bridge }).on('line', line => {
      const { nonce, probe, writer, other } = JSON.parse(line)
      const child = writer && spawn(process.execPath, ['-e', writerScript, other ?? ''], {
        detached: true, stdio: 'ignore',
      })
      if (child) child.unref()
      const manifest = join(process.argv[1], '../../../package.json')
      const { version } = JSON.parse(readFileSync(manifest))
      const runtime = [process.execPath, process.argv[1], manifest, process.argv.at(-1)]
      const tool = probe && JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', toolScript,
        JSON.stringify({ ...probe, runtime })], { timeout: 2000, encoding: 'utf8' }))
      process.stderr.write('diagnostic only\n')
      bridge.write(JSON.stringify({ nonce, version, tool, socket: fstatSync(5).isSocket(), tools: pi.getActiveTools(), files: readdirSync('.'),
        pid: process.pid, writer: child?.pid, cwd: process.cwd(), stream: typeof createAssistantMessageEventStream }) + '\n')
    })
  })
}
