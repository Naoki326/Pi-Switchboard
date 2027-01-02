import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { locks } from 'node:worker_threads'
import type { MergeDraft } from './development.ts'
import type { Revision } from './model.ts'
import { sourceFiles } from './source-files.ts'
import { checkoutRevision, historyPath, snapshotRevision } from './versions.ts'
import { leaseWindows } from './windows-sandbox.ts'
import { lifetime } from './workspace-lifetime.ts'

const exec = promisify(execFile)
const runtime = join(import.meta.dirname, '../node_modules/.sb-tools')

function privateGit(store: string, work: string, index: string) {
  const git = async (...args: string[]) => (await git.bytes(...args)).toString()
  git.bytes = async (...args: string[]) => (await exec('git', [
    '-c', 'core.hooksPath=NUL', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false',
    '-c', 'core.fileMode=false', '-c', 'core.autocrlf=false', '-c', 'gc.auto=0',
    '--git-dir=' + store, '--work-tree=' + work, ...args,
  ], { cwd: store, encoding: 'buffer', maxBuffer: 128 << 20, windowsHide: true,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL', GIT_ALLOW_PROTOCOL: '', GIT_INDEX_FILE: index } })).stdout
  return git
}

// No project process can run during a host file operation. Check a command's
// result before allowing the keeper or Git to walk it, including ignored files.
async function checkTree(work: string, modules?: string) {
  const root = await lstat(work)
  if (!root.isDirectory() || root.isSymbolicLink()) throw Error('开发工作区已被替换')
  // A tool may import ./node_modules explicitly. Only expose the keeper's
  // junction during the command; Git and file tools never walk it.
  if (modules) {
    const link = join(work, 'node_modules')
    if (await readlink(link) !== modules) throw Error('开发依赖目录已变化')
    await unlink(link)
  }
  async function walk(dir: string) {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, item.name)
      if (item.isDirectory()) await walk(path)
      else if (!item.isFile() || (await lstat(path)).nlink !== 1) throw Error('开发工作区不支持链接或特殊文件')
    }
  }
  await walk(work)
}

export async function openWindowsWorkspace(dir: string, id: string, project: string, prior?: Revision, draft?: MergeDraft) {
  const root = prior?.root ?? id
  const store = prior ? await historyPath(dir, root) : join(dir, 'development', root)
  const privateDir = await mkdtemp(join(await realpath(tmpdir()), 'sb-dev-'))
  const temp = join(privateDir, 'box')
  const work = join(temp, 'work'), home = join(temp, 'home'), scratch = join(temp, 'tmp')
  const git = privateGit(store, work, join(privateDir, 'index'))
  let guard: Awaited<ReturnType<typeof leaseWindows>> | undefined
  const lease = lifetime(async () => {
    await guard?.close()
    await rm(privateDir, { recursive: true, force: true, maxRetries: 3 })
  })
  const { track, close } = lease
  function local(path: string) {
    const name = relative(project, resolve(project, path))
    if (isAbsolute(name) || name === '..' || name.startsWith('..' + sep) || name.includes(':')) throw Error('路径超出开发工作区')
    return join(work, name)
  }
  async function put(name: string, data: Buffer) {
    const file = local(name)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, data, { flag: 'wx' })
  }
  try {
    await mkdir(temp)
    await Promise.all([work, home, scratch].map(path => mkdir(path)))
    const sandbox = guard = await leaseWindows(temp)
    if (!prior) {
      await mkdir(store, { recursive: true })
      await exec('git', ['init', '--bare', '--template=', '-q', store], { cwd: privateDir,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL' } })
    }
    // Ignore guest filters and preserve original CRLF and binary bytes on every checkout.
    const info = join(store, 'info')
    const attributes = join(info, 'attributes')
    const rules = '* -text -eol -crlf -filter -ident -working-tree-encoding\n'
    await mkdir(info, { recursive: true })
    if (await realpath(info) !== info) throw Error('代码历史库属性目录已变化')
    const current = await readFile(attributes, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error })
    if (current === undefined) {
      const next = join(info, 'attributes-' + crypto.randomUUID())
      await writeFile(next, rules, { flag: 'wx' })
      try { await link(next, attributes) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || await readFile(attributes, 'utf8') !== rules) throw error
      } finally { await unlink(next) }
    } else if (current !== rules) throw Error('代码历史库属性不匹配')
    let base: string
    if (prior) {
      await checkoutRevision(git, prior)
      base = prior.base
      await checkTree(work)
    } else {
      const executable: string[] = []
      if (draft) {
        for (const [name, { data, mode }] of draft.original) {
          await put(name, data)
          if (mode & 0o111) executable.push(name)
        }
      } else {
        for await (const { name, data, mode } of sourceFiles(project, dir)) {
          await put(name, data)
          if (mode & 0o111) executable.push(name)
        }
      }
      await git('add', '--force', '.')
      for (const name of executable) await git('update-index', '--chmod=+x', '--', name)
      base = (await git('write-tree')).trim()
      await git('update-ref', 'refs/snapshots/base', base)
      if (draft) for (const { name, after } of draft.changes) {
        if (draft.original.has(name)) await unlink(local(name))
        if (after) await put(name, after.data)
      }
    }

    const node = join(runtime, 'bin/node.exe')
    const env: NodeJS.ProcessEnv = {
      HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: scratch, TMP: scratch, TMPDIR: scratch,
      SystemRoot: process.env.SystemRoot, PATH: join(runtime, 'bin'),
      NODE_OPTIONS: '--preserve-symlinks --preserve-symlinks-main --require=' + JSON.stringify(join(runtime, 'windows-node.mjs')),
      CHROME: join(runtime, 'browser/chrome-headless-shell.exe'), LANG: 'C.UTF-8',
      npm_config_script_shell: join(runtime, 'bin/sb-script.exe'), npm_config_offline: 'true', npm_config_cache: join(home, 'npm-cache'),
    }
    const lock = await readFile(join(work, 'package-lock.json')).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    const key = lock && createHash('sha256').update(lock).digest('hex')
    const deps = join(runtime, key || 'browser', 'node_modules')
    const modules = await lstat(deps).then(() => deps, error => {
      if (error.code !== 'ENOENT') throw error
    })

    let unsafe = false
    function serial<T>(signal: AbortSignal, operation: () => Promise<T>) {
      return locks.request(temp, { signal }, () => {
        if (unsafe) throw Error('开发工作区尚未确认安全回收')
        return operation()
      })
    }
    function tool<A extends unknown[], T>(fn: (...args: A) => Promise<T>) {
      return track((...args: A) => serial(lease.signal, () => fn(...args)))
    }
    const command = track(async (script: string, signal?: AbortSignal, timeout?: number, stream?: (data: Buffer) => void) => {
      const deadline = timeout ? AbortSignal.timeout(timeout * 1000) : undefined
      const stop = AbortSignal.any([lease.signal, ...signal ? [signal] : [], ...deadline ? [deadline] : []])
      const chunks: Buffer[] = []
      try {
        return await serial(stop, async () => {
          await writeFile(join(temp, 'command.sh'), script)
          stop.throwIfAborted()
          unsafe = true
          const link = join(work, 'node_modules')
          const mount = modules && !await lstat(link).catch(error => {
            if (error.code !== 'ENOENT') throw error
          }) ? modules : undefined
          if (mount) await symlink(mount, link, 'junction')
          const code = await sandbox.execute([node, join(runtime, 'commands/windows-command.mjs')], env, stop,
            stream ?? (chunk => chunks.push(chunk)))
          await checkTree(work, mount)
          unsafe = false
          stop.throwIfAborted()
          return { code, text: Buffer.concat(chunks).toString() }
        })
      } catch (error) {
        if (stop.aborted) throw Error(deadline?.aborted ? 'timeout:' + timeout : 'aborted')
        throw error
      }
    })
    return {
      git, base, command, close, track,
      snapshot: tool(() => snapshotRevision(git, id, root, base)),
      read: tool((path: string) => readFile(local(path), 'utf8')),
      readFile: tool((path: string) => readFile(local(path))),
      write: tool((path: string, data: string | Buffer) => writeFile(local(path), data)),
      access: tool(async (path: string) => {
        if (!(await lstat(local(path))).isFile()) throw Error('不是普通文件')
      }),
      mkdirParent: tool(async (path: string) => { await mkdir(local(path), { recursive: true }) }),
      list: tool(async (path: string) => (await readdir(local(path), { withFileTypes: true }))
        .map(file => file.name + (file.isDirectory() ? '/' : '') + '\n').join('')),
      grep: tool(async (path: string, pattern: string) => {
        const matches: string[] = []
        async function search(file: string) {
          if ((await lstat(file)).isDirectory()) {
            for (const child of await readdir(file)) await search(join(file, child))
          } else {
            const text = await readFile(file, 'utf8')
            if (!text.includes('\0')) text.split('\n').forEach((line, i) => {
              if (line.includes(pattern)) matches.push(relative(work, file).split(sep).join('/') + ':' + (i+1) + ':' + line)
            })
          }
        }
        await search(local(path))
        return matches.length ? matches.join('\n') + '\n' : '未找到\n'
      }),
    }
  } catch (error) {
    await close()
    throw error
  }
}
