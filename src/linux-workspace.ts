import { createHash } from 'node:crypto'
import { relative, resolve, sep } from 'node:path'
import { locks } from 'node:worker_threads'
import { linuxRuntime } from './linux-runtime.ts'
import { acquireBaseline, openWorkspaceDirectory } from './workspace-cleanup.ts'
import { checkoutRevision } from './versions.ts'
import type { Revision } from './model.ts'

const runtime = '/var/lib/pi-switchboard'
const node = '/runtime/bin/node'
const box = [
  '/usr/bin/bwrap', '--unshare-user', '--unshare-all', '--disable-userns', '--die-with-parent', '--new-session',
  '--uid', '65534', '--gid', '65534', '--cap-drop', 'ALL', '--clearenv',
  ...['bin', 'lib', 'lib64', 'share'].flatMap(name => ['--ro-bind', `/usr/${name}`, `/usr/${name}`]),
  '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
  '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--ro-bind', runtime + '/runtime', '/runtime',
  '--setenv', 'PATH', '/runtime/bin:/usr/bin', '--setenv', 'HOME', '/tmp', '--setenv', 'LANG', 'C.UTF-8',
]

const importFiles = `
  for (const [name, data, mode] of JSON.parse(require('fs').readFileSync(0))) {
    if (data === null) { require('fs').unlinkSync(name); continue }
    require('fs').mkdirSync(require('path').dirname(name), {recursive:true})
    require('fs').writeFileSync(name, Buffer.from(data,'base64'), {mode})
  }`
// Wait for a reply to the ready byte. EOF during startup must not run even
// the first shell builtin. After launch, EOF exits PID 1 and stops its tree.
const shell = `
  require('fs').writeSync(2, Buffer.of(0))
  process.stdin.on('end', () => process.exit(130)).once('data', () => {
    const cmd = require('child_process').spawn('/bin/bash', ['-c', process.argv[1]], {stdio:['ignore','inherit','inherit']})
    cmd.on('exit', code => process.exit(code ?? 1))
  })`

function isolationFailure(error: Error) {
  return Error(`无法启动项目隔离环境：${error.message}`, { cause: error })
}

function launchFailure(error: Error) {
  if (/^bwrap: .*\boverlay(?:fs)?\b|^(?:\/usr\/bin\/)?mkdir:/im.test(error.message)) {
    return Error(`项目存储不可用（OverlayFS）：${error.message}`, { cause: error })
  }
  return isolationFailure(error)
}

async function startIsolation(store: string) {
  try {
    const { history, start } = await linuxRuntime(store)
    return { history, launch: start, ...await openWorkspaceDirectory(start) }
  } catch (error) {
    throw launchFailure(error as Error)
  }
}

// Only the private Git process sees history and the per-workspace index.
export async function openLinuxWorkspace(store: string, project: string) {
  const { history, launch, temp, start, close: closeRun } = await startIsolation(store)
  // Queue before spawning: a process waiting inside flock cannot see an
  // aborted command pipe. Each Run owns exactly one upper/work pair.
  const lifetime = new AbortController()
  let work: string[]
  const control = ['--bind', history, '/history', '--bind', temp + '/index', '/index',
    '--setenv', 'GIT_INDEX_FILE', '/index/current', '--', '/usr/bin/git', '-c', 'core.quotePath=false',
    '--git-dir=/history', '--work-tree=/work']
  let tools: string[]
  async function run(args: string[], data?: string | Buffer) {
    return (await binary(args, data)).toString()
  }
  function binary(args: string[], data: string | Buffer = '') {
    return locks.request(temp, { signal: lifetime.signal }, () => new Promise<Buffer>((ok, fail) => {
      const child = start(args)
      const bytes: Buffer[] = []
      let err = ''
      child.stdout.on('data', chunk => bytes.push(chunk))
      child.stderr.on('data', chunk => { err += chunk })
      child.on('error', error => fail(isolationFailure(error)))
      let pipeError: Error | undefined
      child.stdin.on('error', error => { pipeError = error }).end(data)
      child.on('close', code => {
        if (code === 0 && !pipeError) return ok(Buffer.concat(bytes))
        if (/^(bwrap|flock):/m.test(err)) return fail(launchFailure(Error(err)))
        fail(pipeError ?? Error(err || `隔离环境退出 ${code}`))
      })
    }))
  }
  const git = (...args: string[]) => run([...work, ...control, ...args])
  let baseline: Awaited<ReturnType<typeof acquireBaseline>> | undefined
  async function prepare(key: string, args: string[], input?: string) {
    baseline = await acquireBaseline(key, async () => {
      const directory = await openWorkspaceDirectory(launch).catch(error => { throw launchFailure(error) })
      try {
        await run(directory.lock([...box, '--bind', directory.temp + '/work', '/work', '--chdir', '/work', ...args]), input)
        return directory
      } catch (error) {
        await directory.close()
        throw error
      }
    })
    // Keep the kernel lock for the actual mount lifetime, independent of
    // the WSL launcher and its pipes.
    work = baseline.lock(['/usr/bin/flock', '--exclusive', '--close', temp + '/overlay/', ...box,
      '--overlay-src', baseline.lower, '--overlay', temp + '/work', temp + '/overlay', '/work', '--chdir', '/work'])
  }
  const importer = ['--', node, '-e', importFiles]
  function initialize(input: string) {
    // Local bytes (including modes) may differ from Git's normalized tree.
    const digest = createHash('sha256').update(input).digest('hex')
    return prepare(`local:${project}:${digest}`, importer, input)
  }
  async function checkout(prior: Revision) {
    // Validate history and seed only the private index, even on a cache hit.
    const index = (...args: string[]) => run([...box, '--dir', '/work', '--chdir', '/work', ...control, ...args])
    await checkoutRevision(index, prior, 'index')
    try {
      await prepare(history + ':' + prior.tree, [...control, 'checkout-index', '--all'])
    } catch (error) {
      throw Error(`接续版本 ${prior.tree} 无法检出：${(error as Error).message}`, { cause: error })
    }
  }
  async function close() {
    // End command pipes before the keeper waits for their shared locks.
    lifetime.abort(Error('aborted'))
    try { await locks.request(temp, closeRun) }
    finally {
      const held = baseline
      baseline = undefined
      await held?.release()
    }
  }
  const load = (input: string) => run([...work, ...importer], input)
  async function openTools() {
    tools = [...work, '--setenv', 'CHROME', '/runtime/browser/chrome']
    const hash = await run([...work, '--', node, '-e', `const fs = require('fs'); if (fs.existsSync('package-lock.json')) process.stdout.write(require('crypto').createHash('sha256').update(fs.readFileSync('package-lock.json')).digest('hex'))`])
    if (hash) tools.push('--ro-bind-try', runtime + '/deps/' + hash + '/node_modules', '/node_modules')
    return { read, readFile, write, command, access, list, grep, mkdirParent }
  }
  function local(path: string) {
    const name = relative(project, resolve(project, path))
    if (name === '..' || name.startsWith('..' + sep) || name.includes(':')) throw Error('路径超出开发工作区')
    return '/work/' + name.replaceAll('\\', '/')
  }
  function readFile(path: string) {
    return binary([...tools, '--', '/usr/bin/cat', '--', local(path)])
  }
  async function read(path: string) {
    return (await readFile(path)).toString()
  }
  async function mkdirParent(path: string) {
    await run([...tools, '--', '/usr/bin/mkdir', '-p', '--', local(path)])
  }
  async function write(path: string, text: string | Buffer) {
    await run([...tools, '--', node, '-e', `const fs = require('fs'); fs.writeFileSync(process.argv[1], fs.readFileSync(0))`, local(path)], text)
  }
  async function command(command: string, signal?: AbortSignal, timeout?: number, stream?: (data: Buffer) => void) {
    signal?.throwIfAborted()
    const signals = [lifetime.signal]
    if (signal) signals.push(signal)
    const deadline = timeout ? AbortSignal.timeout(timeout * 1000) : undefined
    if (deadline) signals.push(deadline)
    const stop = AbortSignal.any(signals)
    return locks.request(temp, { signal: stop }, () => new Promise<{ code: number; text: string }>((ok, fail) => {
      const child = start([...tools, '--as-pid-1', '--', node, '-e', shell, '--', command])
      const abort = () => child.stdin.end()
      let pipeError: Error | undefined
      child.stdin.on('error', error => { pipeError = error })
      stop.addEventListener('abort', abort)
      let text = ''
      const output = (chunk: Buffer) => { if (stream) stream(chunk); else text += chunk }
      let started = false, diagnostic = ''
      child.stdout.on('data', output)
      child.stderr.on('data', (chunk: Buffer) => {
        if (started) return output(chunk)
        const marker = chunk.indexOf(0)
        if (marker < 0) { diagnostic += chunk; return }
        started = true
        if (!stop.aborted) child.stdin.write('1')
        if (marker + 1 < chunk.length) output(chunk.subarray(marker + 1))
      })
      child.on('error', error => fail(isolationFailure(error)))
      child.on('close', code => {
        stop.removeEventListener('abort', abort)
        if (stop.aborted) fail(stop.reason)
        else if (!started) fail(launchFailure(Error(diagnostic || text || `退出 ${code}`)))
        else if (pipeError) fail(pipeError)
        else ok({ code: code ?? 1, text })
      })
    })).catch(error => {
      if (stop.aborted) throw Error(deadline && stop.reason === deadline.reason ? `timeout:${timeout}` : 'aborted')
      throw error
    })
  }
  async function access(path: string) {
    await run([...tools, '--', '/usr/bin/test', '-f', local(path)])
  }
  async function list(path: string) {
    return run([...tools, '--', '/usr/bin/ls', '-Ap', '--', local(path)])
  }
  async function grep(path: string, pattern: string) {
    const output = await run([...tools, '--', '/bin/bash', '-c',
      'grep -rnIF -- "$1" "$2"; status=$?; if [ "$status" = 1 ]; then echo "未找到"; else exit "$status"; fi',
      'grep', pattern, local(path)])
    return output.replaceAll(/^\/work\//gm, '')
  }
  return { git, initialize, load, checkout, openTools, close }
}
