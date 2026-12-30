import { execFile } from 'node:child_process'
import { checkoutRevision, commitDelivery, historyPath, snapshotRevision } from './versions.ts'
import { linuxRuntime } from './linux-runtime.ts'
import { openWorkspaceDirectory } from './workspace-cleanup.ts'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type { Revision } from './model.ts'

const exec = promisify(execFile)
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

export async function* sourceFiles(project: string, dir: string) {
  if (project === dir || project.startsWith(dir + sep)) throw Error('不能把 Switchboard 数据目录用作项目')
  const mac = process.platform === 'darwin'
  const git = async (...args: string[]) => (await exec(mac ? '/usr/bin/git' : 'git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd: project, ...(mac && { timeout: 30000, env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }),
  })).stdout
  let root = project
  while (dirname(root) !== root && !existsSync(join(root, '.git'))) root = dirname(root)
  const index = existsSync(join(root, '.git')) ? undefined : await mkdtemp(join(dir, 'source-'))
  let names: string
  try {
    if (index) await git('init', '--bare', '-q', index)
    names = await git(...index ? ['--git-dir=' + index, '--work-tree=' + project] : [],
      'ls-files', '-z', '--stage', '--cached', '--others', '--exclude-standard', '--', '.')
  } finally {
    if (index) await rm(index, { recursive: true })
  }
  for (const record of names.split('\0').filter(Boolean)) {
    // Only staged records have a mode, object ID and stage before the tab.
    const header = /^(\d{6}) [0-9a-f]{40,64} [0-3]\t/.exec(record)
    const mode = header?.[1] ?? '100644'
    const name = record.slice(header?.[0].length ?? 0)
    if (name.split('/').includes('..')) throw Error('项目文件路径无效')
    if (mode === '160000' || mode === '120000') throw Error(`开发副本暂不支持子模块或链接：${name}`)
    if (/(^|\/)(\.switchboard|\.scratch|\.pi|\.ssh|\.git|\.env(?:\..*)?|\.npmrc|auth\.json|[^/]+\.(pem|key|pfx))($|\/)/i.test(name)) continue
    const file = join(project, name)
    try {
      if ((await realpath(file)) !== file) throw Error(`请先检查项目中的链接：${name}`)
      if (file === dir || file.startsWith(dir + sep) || !(await stat(file)).isFile()) continue
      yield { name, data: await readFile(file), mode: mode === '100755' ? 0o755 : 0o644 }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

async function sourceInput(project: string, dir: string) {
  const files: [string, string, number][] = []
  for await (const { name, data, mode } of sourceFiles(project, dir)) files.push([name, data.toString('base64'), mode])
  return JSON.stringify(files)
}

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

export type Workspace = Awaited<ReturnType<typeof openWorkspace>>

// A conflict workspace starts from the exact local bytes observed by the
// merger, not a later checkout. Overlay only after recording that baseline.
type DraftFile = { data: Buffer; mode: number }
export type MergeDraft = { original: Map<string, DraftFile>; changes: { name: string; after?: DraftFile }[] }

export async function openWorkspace(dir: string, id: string, project: string, prior?: Revision, draft?: MergeDraft) {
  const root = prior?.root ?? id
  const store = prior ? await historyPath(dir, root) : join(dir, 'development', root)
  const input = prior ? undefined : draft
    ? JSON.stringify([...draft.original].map(([name, file]) => [name, file.data.toString('base64'), file.mode]))
    : await sourceInput(project, dir)
  if (!prior) await mkdir(store, { recursive: true })
  const linux = await linuxRuntime(store)
  const { history } = linux
  const { temp, start, close } = await openWorkspaceDirectory(linux.start)
  const work = [...box, '--bind', temp + '/work', '/work', '--chdir', '/work']
  const control = [...work, '--bind', history, '/history', '--bind', temp + '/index', '/index',
    '--setenv', 'GIT_INDEX_FILE', '/index/current']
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
      child.on('error', fail)
      child.on('close', code => code === 0 ? ok(Buffer.concat(bytes)) : fail(Error(err || `隔离环境退出 ${code}`)))
      child.stdin.on('error', fail).end(data)
    })
  }
  const git = (...args: string[]) => run([...control, '--', '/usr/bin/git', '-c', 'core.quotePath=false',
    '--git-dir=/history', '--work-tree=/work', ...args])
  let base: string
  try {
    if (prior) {
      base = prior.base
      await checkoutRevision(git, prior)
    } else {
      await run([...control, '--', node, '-e', importFiles], input)
      await git('init', '-q')
      await git('add', '--force', '.')
      base = (await git('write-tree')).trim()
      await git('update-ref', 'refs/snapshots/base', base)
      if (draft) {
        const overlay = draft.changes.map(({ name, after }) => [name, after?.data.toString('base64'), after?.mode])
        await run([...work, '--', node, '-e', importFiles], JSON.stringify(overlay))
      }
    }
    const hash = await run([...work, '--', node, '-e', `const fs = require('fs'); if (fs.existsSync('package-lock.json')) process.stdout.write(require('crypto').createHash('sha256').update(fs.readFileSync('package-lock.json')).digest('hex'))`])
    if (hash) tools.push('--ro-bind-try', runtime + '/deps/' + hash + '/node_modules', '/node_modules')
  } catch (error) {
    await close()
    throw error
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
  const snapshot = () => snapshotRevision(git, id, root, base)
  // A candidate handback pins the selected tree, not any files produced while checking it.
  async function pin(revision: Revision) {
    await git('update-ref', `refs/snapshots/${id}/${revision.tree}`, revision.tree)
    return revision
  }
  const commit = (taskId: number, revision: Revision) => commitDelivery(git, taskId, id, revision, prior)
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
      child.on('error', fail)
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
  // Check the committed tree content, not a mutable working file or the host project.
  async function contains(tree: string, path: string, excerpt: string) {
    const entry = await git('--literal-pathspecs', 'ls-tree', '-z', tree, '--', path)
    if (!/^100(?:644|755) blob /.test(entry) || !entry.endsWith(`\t${path}\0`)) return false
    return (await git('cat-file', 'blob', `${tree}:${path}`)).includes(excerpt)
  }
  return { base, read, readFile, write, command, snapshot, pin, commit, close, access, list, grep, mkdirParent, contains }
}
