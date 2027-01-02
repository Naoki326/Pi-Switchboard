import { execFileSync, fork, spawn } from 'node:child_process'
import { hash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { duplexPair, type Duplex, type Writable } from 'node:stream'
import { deserialize, serialize } from 'node:v8'

// wsl.exe only transports stdio. Keep framing outside both sandboxes: neither
// Pi's RPC stdout nor an extension's output is ever parsed as keeper control.
type Keeper = 'pi-keeper.ts' | 'extension-keeper.ts'
function data(channel: number, bytes: Buffer) { return `${channel}${bytes.toString('base64')}\n` }
function relay(source: NodeJS.ReadableStream, target: Writable, channel: number) {
  source.on('data', bytes => {
    if (target.writable && !target.write(data(channel, bytes))) {
      source.pause()
      target.once('drain', () => source.resume())
    }
  })
}

export function wslKeeper(name: Keeper, paths: string[] = []) {
  // Keep the WSL launcher's directory handle off the disposable worker directory.
  const child = spawn('wsl.exe', ['-d', 'Ubuntu', '--cd', dirname(import.meta.dirname), '--exec', '/usr/bin/env', '-i',
    '/var/lib/pi-switchboard/runtime/bin/node', `./${basename(import.meta.dirname)}/wsl-keeper.ts`, name, ...paths],
  { env: {}, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const [input, rpc] = duplexPair()
  const [output, reply] = duplexPair()
  const [bridge, socket] = duplexPair()
  const { stdin: transport, stdout: received } = child
  const keeper = Object.assign(new EventEmitter(), {
    pid: child.pid, unref: () => child.unref(),
    stdin: input, stdout: output, stderr: child.stderr, stdio: [input, output, child.stderr, null, null, bridge],
    connected: true,
    send(message: unknown) { transport.write(data(3, serialize(message))) },
    disconnect() {
      keeper.connected = false
      transport.end()
    },
  })
  function fail(error: Error) {
    if (keeper.connected) keeper.emit('error', error)
  }
  child.on('error', fail)
  child.stderr.resume()
  transport.on('error', fail)
  relay(rpc, transport, 0)
  relay(socket, transport, 5)
  createInterface({ input: received }).on('line', line => {
    try {
      if (line[0] === '3') keeper.emit('message', JSON.parse(line.slice(1)))
      else if (line[0] === '1' || line[0] === '5') {
        const stream = line[0] === '1' ? reply : socket
        if (stream.writable) stream.write(Buffer.from(line.slice(1), 'base64'))
      } else fail(Error('WSL 守护通道异常'))
    } catch { fail(Error('WSL 守护回执无效')) }
  })
  child.once('close', code => {
    keeper.connected = false
    rpc.end()
    reply.end()
    socket.end()
    keeper.emit('exit', code)
  })
  return keeper
}

async function serve(name: Keeper, paths: string[]) {
  process.chdir('/')
  // Both keepers use the Linux installation selected by Switchboard's own
  // lockfile, never Windows node_modules or a project supplied by the user.
  const lock = join(import.meta.dirname, '../package-lock.json')
  if (realpathSync(lock) !== lock) throw Error('工作台依赖锁不能是链接')
  const distribution = join('/var/lib/pi-switchboard/deps', hash('sha256', readFileSync(lock)))
  const args = paths.map(path => execFileSync('/usr/bin/wslpath', ['-a', path.replaceAll('\\', '/')], { encoding: 'utf8' }).trimEnd())
  const child = fork(new URL(name, import.meta.url), args, {
    // WSL tears down the launcher session when Windows disappears. The keeper
    // must outlive it to observe IPC EOF and attest namespace cleanup.
    cwd: '/', env: { SWITCHBOARD_WSL_DISTRIBUTION: distribution }, detached: true, execArgv: [], serialization: 'advanced',
    stdio: name === 'pi-keeper.ts' ? ['pipe', 'pipe', 'ignore', 'ipc', 'ignore', 'pipe'] : ['pipe', 'pipe', 'ignore', 'ipc'],
  })
  const bridge = child.stdio.at(5) as Duplex | undefined
  const stop = () => { if (child.connected) child.disconnect() }
  process.stdout.on('error', stop)
  process.stdin.on('end', stop).on('error', stop)
  child.stdin!.on('error', stop)
  bridge?.on('error', stop)
  child.on('message', message => process.stdout.write(`3${JSON.stringify(message)}\n`))
  relay(child.stdout!, process.stdout, 1)
  if (bridge) relay(bridge, process.stdout, 5)
  const lines = createInterface({ input: process.stdin })
  child.once('exit', code => {
    process.exitCode = code ?? 1
    lines.close()
    process.stdin.destroy()
  })
  for await (const line of lines) {
    const bytes = Buffer.from(line.slice(1), 'base64')
    if (line[0] === '3') child.send(deserialize(bytes))
    else {
      const pipe = line[0] === '0' ? child.stdin! : bridge!
      if (!pipe.write(bytes)) await once(pipe, 'drain')
    }
  }
}

if (import.meta.main) {
  const name = process.argv[2]
  if (process.platform !== 'linux' || (name !== 'pi-keeper.ts' && name !== 'extension-keeper.ts')) throw Error('未知 WSL 守护入口')
  await serve(name, process.argv.slice(3))
}
