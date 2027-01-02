import { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:net'
import { Duplex } from 'node:stream'

// Node 25's isolated --test runner loads --require before spawning, but not --import.
// AppContainer redirects TEMP to a missing package directory. Use the granted TMPDIR.
if (process.env.TMPDIR) process.env.TEMP = process.env.TMP = process.env.TMPDIR
for (const name of ['realpath', 'realpathSync']) {
  const native = fs[name].native
  fs[name] = Object.assign(native, { native })
}
syncBuiltinESMExports()

// Windows binds the server synchronously. The child can inherit the client fd
// immediately; Duplex buffers parent writes until the accept callback runs.
function localPipe(index) {
  const path = '\\\\.\\pipe\\LOCAL\\' + randomUUID()
  const server = createServer({ pauseOnConnect: true })
  server.listen({ path, exclusive: true })
  let fd
  try {
    fd = fs.openSync(path, 'r+')
  } catch (error) {
    server.close()
    throw error
  }
  let socket
  const stream = new Duplex({
    // Releasing stdin on finish sends EOF to the child. Extra fds are duplex (CDP).
    readable: index !== 0,
    allowHalfOpen: false,
    construct(done) {
      server.once('connection', connection => {
        server.close()
        socket = connection
        socket.on('error', error => stream.destroy(error))
        socket.on('data', chunk => { if (!stream.push(chunk)) socket.pause() })
        socket.on('end', () => stream.push(null))
        done()
      })
    },
    read() { socket.resume() },
    write(chunk, encoding, done) { socket.write(chunk, encoding, done) },
    final(done) { socket.end(done) },
    destroy(error, done) { socket.destroy(); done(error) },
  })
  return { index, fd, stream }
}

// The test runner and execFile use Node's internal spawn reference, so adapt
// the shared ChildProcess method rather than the exported spawn function.
const spawn = ChildProcess.prototype.spawn
ChildProcess.prototype.spawn = function (options) {
  const stdio = options.stdio ?? 'pipe'
  if (stdio !== 'pipe' && !Array.isArray(stdio)) return spawn.call(this, options)
  const slots = stdio === 'pipe' ? [] : [...stdio]
  const pipes = []
  try {
    for (let i = 0; i < Math.max(3, slots.length); i++) {
      const slot = slots[i] ?? (i < 3 ? 'pipe' : 'ignore')
      if (slot !== 'pipe' && !(typeof slot === 'number' && slot < 0)) continue
      const pipe = localPipe(i)
      pipes.push(pipe)
      slots[i] = pipe.fd
    }
    const result = spawn.call(this, { ...options, stdio: slots })
    for (const { index, stream } of pipes) {
      this.stdio[index] = stream
      if (index === 0) this.stdin = stream
      if (index === 1) this.stdout = stream
      if (index === 2) this.stderr = stream
      // Node only waits for streams it created itself. Count our output pipes too.
      if (index > 0) {
        this._closesNeeded++
        stream.once('close', () => {
          if (++this._closesGot === this._closesNeeded) this.emit('close', this.exitCode, this.signalCode)
        })
      }
    }
    return result
  } catch (error) {
    for (const { stream } of pipes) stream.destroy()
    throw error
  } finally {
    for (const { fd } of pipes) fs.closeSync(fd)
  }
}
