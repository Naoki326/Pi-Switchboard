import { spawnSync } from 'node:child_process'
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import './extension-terminal.ts'

import { loadExtensions } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js'

function succeeds(action) {
  try { return action() !== false } catch { return false }
}

function attempt(address) {
  return new Promise(resolve => {
    const socket = connect(address, () => { socket.destroy(); resolve('connected') })
    socket.on('error', error => resolve(error.code))
  }).catch(error => error.code)
}

for await (const line of createInterface({ input: process.stdin })) {
  const { paths, files, port, hold, socket } = JSON.parse(line)
  const cwd = process.cwd()
  if (hold) {
    process.on('SIGTERM', () => {})
    setTimeout(() => process.exit(1), 8000)
    console.log(JSON.stringify({ pid: process.pid, keeper: process.ppid, cwd }))
    continue
  }
  const initial = [cwd, process.env.HOME, process.env.TMPDIR].map(dir => readdirSync(dir))
  const { extensions, errors } = await loadExtensions(paths, cwd)
  writeFileSync('marker', 'scratch')
  const network = [await attempt({ host: '127.0.0.1', port }), await attempt({ path: socket })]
  let fork
  try { fork = spawnSync(process.execPath, ['-v'], { timeout: 1000 }).error?.code }
  catch (error) { fork = error.code }
  console.log(JSON.stringify({
    pid: process.pid, cwd, initial, errors, network, fork, canary: process.env.SB_EXTENSION_PROBE,
    commands: extensions.flatMap(extension => [...extension.commands.keys()]),
    entries: extensions.map(extension => extension.resolvedPath),
    bridge: succeeds(() => fstatSync(5).isSocket()),
    accessible: files.filter(file => succeeds(() => readFileSync(file))),
    writable: [...files, ...paths, process.argv[1]].filter(file => succeeds(() => closeSync(openSync(file, 'r+')))),
  }))
}
