import { relative, resolve, sep } from 'node:path'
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
const shell = `
  const cmd = require('child_process').spawn('/bin/bash', ['-c', process.argv[1]], {stdio:['ignore','inherit','inherit']})
  process.stdin.resume().on('end', () => process.exit(130))
  cmd.on('exit', code => process.exit(code ?? 1))`

function isolationFailure(error: Error) {
  return Error(`无法启动项目隔离环境：${error.message}`, { cause: error })
}

async function startIsolation(store: string) {
  try {
    const { history, start } = await linuxRuntime(store)
    return { history, launch: start, ...await openWorkspaceDirectory(start) }
  } catch (error) {
    throw isolationFailure(error as Error)
  }
}

// Only the private Git process sees history and the per-workspace index.
export async function openLinuxWorkspace(store: string, project: string) {
  const { history, launch, temp, start, close: closeRun } = await startIsolation(store)
  const work = [...box, '--bind', temp + '/work', '/work', '--chdir', '/work']
  const control = ['--bind', history, '/history', '--bind', temp + '/index', '/index',
    '--setenv', 'GIT_INDEX_FILE', '/index/current', '--', '/usr/bin/git', '-c', 'core.quotePath=false',
    '--git-dir=/history', '--work-tree=/work']
  const tools = [...work, '--setenv', 'CHROME', '/runtime/browser/chrome']
  async function run(args: string[], data?: string | Buffer) {
    return (await binary(args, data)).toString()
  }
  function binary(args: string[], data: string | Buffer = '') {
    return new Promise<Buffer>((ok, fail) => {
      const child = start(args)
      const bytes: Buffer[] = []
      let err = ''
      child.stdout.on('data', chunk => bytes.push(chunk))
      child.stderr.on('data', chunk => { err += chunk })
      child.on('error', error => fail(isolationFailure(error)))
      child.on('close', code => code === 0 ? ok(Buffer.concat(bytes)) : fail(Error(err || `隔离环境退出 ${code}`)))
      child.stdin.on('error', fail).end(data)
    })
  }
  const git = (...args: string[]) => run([...work, ...control, ...args])
  let baseline: Awaited<ReturnType<typeof acquireBaseline>> | undefined
  async function checkout(prior: Revision) {
    // Validate the history and seed this Run's index even on a cache hit.
    await checkoutRevision(git, prior, 'index')
    baseline = await acquireBaseline(history + ':' + prior.tree, async () => {
      const directory = await openWorkspaceDirectory(launch)
      try {
        await run(directory.lock([...box, '--bind', directory.temp + '/work', '/work', '--chdir', '/work',
          ...control, 'checkout-index', '--all']))
        return directory
      } catch (error) {
        await directory.close()
        throw Error(`接续版本 ${prior.tree} 无法检出：${(error as Error).message}`, { cause: error })
      }
    })
    await run(baseline.lock([...work, '--ro-bind', baseline.lower, '/lower', '--', '/usr/bin/cp', '-a', '/lower/.', '/work']))
  }
  async function close() {
    try { await closeRun() }
    finally {
      const held = baseline
      baseline = undefined
      await held?.release()
    }
  }
  const load = (input: string) => run([...work, '--', node, '-e', importFiles], input)
  async function openTools() {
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
  function command(command: string, signal?: AbortSignal, timeout?: number, stream?: (data: Buffer) => void) {
    return new Promise<{ code: number; text: string }>((ok, fail) => {
      signal?.throwIfAborted()
      const child = start([...tools, '--as-pid-1', '--', node, '-e', shell, '--', command])
      const abort = () => child.stdin.end()
      signal?.addEventListener('abort', abort)
      let timedOut = false
      const timer = timeout ? setTimeout(() => { timedOut = true; abort() }, timeout * 1000) : undefined
      let text = ''
      const output = (chunk: Buffer) => { if (stream) stream(chunk); else text += chunk }
      child.stdout.on('data', output)
      child.stderr.on('data', output)
      child.on('error', error => fail(isolationFailure(error)))
      child.on('close', code => {
        signal?.removeEventListener('abort', abort)
        clearTimeout(timer)
        if (signal?.aborted) fail(Error('aborted'))
        else if (timedOut) fail(Error(`timeout:${timeout}`))
        else ok({ code: code ?? 1, text })
      })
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
  return { git, load, checkout, openTools, close }
}
