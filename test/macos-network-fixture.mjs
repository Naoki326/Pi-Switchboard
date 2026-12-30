// Copied into each fresh Run. Never run as a host command.
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'

const role = process.argv[2]
const cwd = process.cwd()
const socketPath = cwd + '/page.sock'
const id = readFileSync('marker', 'utf8')
const { peer, hostPid, port, external } = JSON.parse(readFileSync('targets'))
// Fail-safe independent of the cancellation mechanism under test.
setTimeout(() => process.exit(91), 3800)
setInterval(() => appendFileSync(role + '.ticks', '.'), 25)
if (role === 'command') {
  spawn(process.execPath, ['--preserve-symlinks-main', 'probe.mjs', 'child'], { stdio: ['ignore', 'ignore', 'inherit'] })
}
if (role === 'child') {
  const page = spawn(process.execPath, ['--preserve-symlinks-main', 'probe.mjs', 'detached'], { detached: true, stdio: 'ignore' })
  page.unref()
}
if (role === 'detached') {
  const server = http.createServer((req, res) => res.end(id))
  server.listen(socketPath, () => writeFileSync('page.pid', String(process.pid)))
}
writeFileSync(role + '.pid', String(process.pid))
while (!existsSync('go')) await delay(10)
const peerPid = Number(readFileSync('go', 'utf8'))
if (![hostPid, peerPid].every(pid => Number.isSafeInteger(pid) && pid > 1)) throw Error('invalid fixture PID')
function attempt(fn) {
  try { fn(); return 'allowed' } catch (error) { return error.code }
}
function connect(options) {
  return new Promise(resolve => {
    const socket = net.connect(options)
    socket.setTimeout(600, () => { socket.destroy(); resolve('timeout') })
    socket.on('connect', () => { socket.destroy(); resolve('allowed') })
    socket.on('error', error => resolve(error.code))
  })
}
const result = {
  page: await new Promise((resolve, reject) => {
    http.get({ socketPath, agent: false }, response => response.once('data', data => resolve(data.toString()))).on('error', reject)
  }),
  env: process.env.SB69_CREDENTIAL ?? 'absent',
  host: await connect({ host: '127.0.0.1', port }),
  outside: await connect({ host: external, port: 443 }),
  adjacent: await connect({ path: peer + '/page.sock' }),
  // Check the signal boundary without delivering any signal to either control.
  hostSignal: attempt(() => process.kill(hostPid, 0)),
  peerSignal: attempt(() => process.kill(peerPid, 0)),
  files: ['../credential', '../project', '../history', peer + '/marker'].map(path => [
    attempt(() => readFileSync(path)), attempt(() => appendFileSync(path, 'bad')),
  ]),
}
writeFileSync(role + '.json', JSON.stringify(result))
