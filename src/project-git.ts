import { execFile } from 'node:child_process'
import { selectResource, type ResourceChoice } from './project-resources.ts'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DatabaseSync } from 'node:sqlite'
import type { Express } from 'express'
import { Refusal, reject, type Git, type GitSnapshot } from './git-workbench.ts'
import { changes, historyChanges, patch, stage } from './git-changes.ts'
import { addWorktree, directRef, listWorktrees, removeWorktree, selectWorktree } from './git-worktrees.ts'
import { historyPage, references, visibleCommit } from './git-history.ts'

// No raw Git errors, command lines, config values or transport transcripts in HTTP responses.
const boundary = '项目必须是已登记的普通 Git 工作树根目录，不支持外置或共享 Git 目录'
const changed = '项目、实际目标、分支或提交已变化，请重新预览'
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const stripLF = (s: string) => s.replace(/\r?\n$/, '')
const records = (s: string) => s.split('\0').filter(Boolean)

function identity(path: string) {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isDirectory() || realpathSync.native(path) !== path) reject(boundary)
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

function repository(root: string) {
  try {
    const dir = join(root, '.git')
    const key = [root, identity(root), identity(dir), identity(join(dir, 'objects')), identity(join(dir, 'refs'))]
    for (const name of ['HEAD', 'config', 'index', 'packed-refs', 'refs/heads', 'refs/remotes', 'refs/remotes/origin', 'objects/info', 'objects/pack']) {
      if (lstatSync(join(dir, name), { throwIfNoEntry: false })?.isSymbolicLink()) reject(boundary)
    }
    for (const name of ['commondir', 'objects/info/alternates', 'objects/info/http-alternates', 'shallow', 'info/grafts']) {
      if (existsSync(join(dir, name))) reject(boundary)
    }
    return JSON.stringify(key)
  } catch { reject(boundary) }
}

function environment(): NodeJS.ProcessEnv {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|GCM_|SSH_ASKPASS)/i.test(k)))
  const ssh = process.platform === 'win32' ? `"${(process.env.SystemRoot ?? 'C:/Windows').replaceAll('\\', '/')}/System32/OpenSSH/ssh.exe"` : 'ssh'
  return { ...clean, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_SSH_COMMAND: ssh + ' -o BatchMode=yes',
    GIT_NO_LAZY_FETCH: '1', GIT_LFS_SKIP_SMUDGE: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }
}

function command(cwd: string, env: NodeJS.ProcessEnv): Git {
  return (args, failure, input) => new Promise((ok, fail) => {
    const child = execFile('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0',
      '-c', 'maintenance.auto=false', '-c', 'submodule.recurse=false', ...args], { cwd, env, windowsHide: true, timeout: 60_000, maxBuffer: 2 ** 20 },
    (error, stdout) => {
      if (error) fail(new Refusal(failure ?? 'Git 操作失败，请检查仓库、身份配置、改动或输出大小'))
      else ok(stdout)
    })
    child.stdin?.on('error', () => {}).end(input)
  })
}

async function inspect(root: string, path = root, dir = join(root, '.git')) {
  const git = command(path, { ...environment(), GIT_DIR: dir, GIT_ALLOW_PROTOCOL: '' })
  const parts = (await git(['config', '--null', '--show-scope', '--list'], boundary)).split('\0')
  const config = new Map<string, string[]>()
  const credentials: [string, string][] = []
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const scope = parts[i], entry = parts[i + 1], pos = entry.indexOf('\n')
    const key = pos < 0 ? entry : entry.slice(0, pos), value = pos < 0 ? '' : entry.slice(pos + 1)
    if (/^core\.worktree$|^extensions\.(partialclone|worktreeconfig)$/.test(key)) reject(boundary)
    if (scope === 'local' && /^filter\..*\.(process|clean|smudge)$/.test(key)) reject('不支持仓库自定义的文件过滤命令')
    if (['system', 'global'].includes(scope) && /^credential\.(?:.*\.)?(helper|usehttppath|username)$/.test(key)) {
      credentials.push([key, value])
    }
    config.set(key, [...config.get(key) ?? [], value])
  }
  if (realpathSync.native(stripLF(await git(['rev-parse', '--show-toplevel'], boundary))) !== path ||
      stripLF(await git(['rev-parse', '--is-inside-work-tree'], boundary)) !== 'true') reject(boundary)
  return { root, path, dir, git, config, credentials }
}
type Repo = Awaited<ReturnType<typeof inspect>>

async function branch(git: Git, input?: string) {
  const ref = input ? 'refs/heads/' + input : stripLF(await git(['symbolic-ref', '--quiet', '--no-recurse', 'HEAD'], '请先切换到本地分支'))
  if (!ref.startsWith('refs/heads/')) reject('请先切换到本地分支')
  const name = ref.slice('refs/heads/'.length)
  if (/^(HEAD$|refs\/)/i.test(name) || !/^[\p{L}\p{N}_][\p{L}\p{N}._/-]{0,199}$/u.test(name)) reject('分支名无效，请填分支短名，不允许强推或额外引用')
  await git(['check-ref-format', 'refs/heads/' + name], '分支名无效')
  return name
}
async function head(git: Git) {
  const commit = stripLF(await git(['rev-parse', '--verify', 'HEAD^{commit}'], '请先在本机完成首次提交'))
  if (!oid.test(commit)) reject('无法确定当前提交')
  return commit
}

// Resolve once in the real config (including insteadOf/pushInsteadOf). Never feed
// that result back into the same config or use the fetch URL to verify a push.
async function destination({ git, config }: Repo, push: boolean) {
  const urls = config.get('remote.origin.url') ?? []
  const write = config.get('remote.origin.pushurl') ?? []
  if (urls.length !== 1 || write.length > 1 || [...urls, ...write].some(v => !v || /[\r\n]/.test(v))) {
    reject('origin 必须只有一个明确的目标，不允许多地址')
  }
  if (push && (config.has('remote.origin.push') || (config.get('remote.origin.mirror') ?? []).some(v => !/^(false|no|off|0)$/i.test(v)))) {
    reject('不允许镜像、强推或预设的推送引用')
  }
  const url = stripLF(await git(['remote', 'get-url', ...(push ? ['--push'] : []), '--all', 'origin'], '无法解析 origin'))
  if (/[\x00-\x1f\x7f?#\u202a-\u202e\u2066-\u2069]/.test(url)) reject('目标地址不明确或含敏感参数')
  if (isAbsolute(url) || url.startsWith('file:///')) {
    try {
      const raw = url.startsWith('file:///') ? fileURLToPath(url) : url
      if (/^[/\\]{2}/.test(raw)) reject(boundary)
      const path = realpathSync.native(raw)
      if (/[\x00-\x1f\x7f?#\u202a-\u202e\u2066-\u2069]/.test(path) || existsSync(join(path, 'commondir'))) reject(boundary)
      const verify = command(path, { ...environment(), GIT_DIR: path, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_ALLOW_PROTOCOL: '' })
      const [bare, format] = stripLF(await verify(['rev-parse', '--is-bare-repository', '--show-ref-format'])).split(/\r?\n/)
      if (bare !== 'true' || format !== 'files' || lstatSync(join(path, 'packed-refs'), { throwIfNoEntry: false })?.isSymbolicLink()) reject(boundary)
      return { url: path, identity: [identity(path), identity(join(path, 'objects')), identity(join(path, 'refs'))].join('/') }
    } catch { reject('本地目标必须是可访问的裸仓库') }
  }
  const loopback = process.env.SWITCHBOARD_LAB === '1' && /^http:\/\/127\.0\.0\.1:\d+\/[\w./~-]+$/.test(url)
  if (!loopback && !/^(?:(?:https:\/\/|ssh:\/\/(?:git@)?)[a-zA-Z0-9][\w.-]*(?::\d+)?\/|git@[a-zA-Z0-9][\w.-]*:)[\w./~-]+$/.test(url)) {
    reject('仅支持无内嵌凭据的 HTTPS、Git SSH 或本地裸库，请使用本机认证')
  }
  return { url, identity: '' }
}

type Transport = { run: Git; target: Awaited<ReturnType<typeof destination>> }
async function transport<T>(repo: Repo, push: boolean, action: (remote: Transport) => Promise<T>) {
  const target = await destination(repo, push)
  const cwd = await mkdtemp(join(tmpdir(), 'switchboard-git-'))
  try {
    const env = { ...environment(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_ALLOW_PROTOCOL: 'file:http:https:ssh',
      GIT_CEILING_DIRECTORIES: resolve(cwd, '..') }
    const format = stripLF(await repo.git(['rev-parse', '--show-object-format']))
    await command(cwd, env)(['init', '--bare', '--template=', '--object-format=' + format, '-q'])
    // No project refs, aliases, hooks, extra headers, rewrites or push defaults.
    // Restore only system/user credential settings via environment, never argv.
    const settings: NodeJS.ProcessEnv = {}
    const options = [['http.followRedirects', 'false'], ...(target.url.startsWith('https://') ? repo.credentials : [])]
    options.forEach(([key, value], i) => {
      settings['GIT_CONFIG_KEY_' + i] = key
      settings['GIT_CONFIG_VALUE_' + i] = value
    })
    const objects = join(repo.root, '.git', 'objects')
    const run = command(cwd, { ...env, ...settings, GIT_CONFIG_COUNT: String(options.length),
      ...(push ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects) } : { GIT_OBJECT_DIRECTORY: objects }) })
    return await action({ run, target })
  } finally { await rm(cwd, { recursive: true, force: true }).catch(() => {}) }
}

const readError = '无法读取目标，请核对地址、认证、远端读取权限或网络'
async function remoteHead({ run, target }: Transport, ref: string) {
  if (target.identity) directRef(target.url, ref)
  const line = stripLF(await run(['ls-remote', '--symref', '--refs', '--', target.url, ref], readError))
  if (line.startsWith('ref: ')) reject('不支持推送到符号引用')
  if (!line) return null
  const value = line.split('\t')[0]
  if (!oid.test(value) || line !== `${value}\t${ref}`) reject('目标引用不明确')
  return value
}

async function plan(repo: Repo, remote: Transport, to: string, previous?: Plan) {
  const source = await branch(repo.git)
  directRef(join(repo.root, '.git'), 'refs/heads/' + source)
  const commit = await head(repo.git)
  const target = await branch(repo.git, to || source), ref = 'refs/heads/' + target
  const { url, identity } = remote.target
  if (previous && (source !== previous.source || commit !== previous.commit || url !== previous.url || identity !== previous.identity)) reject(changed)
  const base = await remoteHead(remote, ref)
  if (previous && base !== previous.base) reject(changed)
  if (base === commit) reject('目标已经是当前提交，无需推送')
  if (base) await remote.run(['merge-base', '--is-ancestor', base, commit], '无法确认快进（非快进或缺少基线），请先抓取并核对历史')
  const pending = (await remote.run(['rev-list', '--max-count=501', commit, ...(base ? ['^' + base] : [])])).trim().split('\n')
  if (pending.length > 500 || !pending.every(v => oid.test(v))) reject('无法完整预览待推提交（上限 500 条）')
  return { source, commit, target, ref, url, identity, base, pending }
}
type Plan = { source: string; commit: string; target: string; ref: string; url: string; identity: string; base: string | null; pending: string[] }

async function push(repo: Repo, remote: Transport, previous: Plan, check: () => void) {
  const current = await plan(repo, remote, previous.target, previous)
  if (JSON.stringify(current) !== JSON.stringify(previous) || await head(repo.git) !== previous.commit ||
      await branch(repo.git) !== previous.source || JSON.stringify(await destination(await inspect(repo.root, repo.path, repo.dir), true)) !== JSON.stringify(remote.target)) reject(changed)
  check()
  const { url, commit, ref, base } = current
  if (current.identity) directRef(url, ref)
  // Explicit lease is a compare-and-swap against the *proven ancestor* (or
  // absent ref), not permission to replace history. Close the ls-remote race.
  const failed = await remote.run(['push', '--no-follow-tags', '--recurse-submodules=no',
    `--force-with-lease=${ref}:${base ?? ''}`, '--', url, `${commit}:${ref}`]).then(() => false, () => true)
  try {
    const actual = await remoteHead(remote, ref)
    if (actual === commit) return { state: 'verified', commit, actual, message: '已回读核实目标分支' }
    const reason = failed ? '推送失败或被拒绝，请核对认证、写权限和分支进度' : '回读不匹配'
    return { state: 'unverified', commit, actual, message: `${reason}；未核验，不会自动重推` }
  } catch {
    return { state: 'unverified', commit, message: '无法回读，推送结果未核验；请直接检查目标，不会自动重推' }
  }
}

const status = (git: Git) => git(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=normal', '--ignore-submodules=dirty'])
async function fetchBranch(repo: Repo, update: boolean, check: () => void) {
  const { git } = repo
  const name = await branch(git), ref = 'refs/heads/' + name
  const original = await head(git)
  if (update && (repo.config.has(`branch.${name}.mergeoptions`) || await status(git))) reject('请先清理工作区、暂存区和自定义合并选项')
  return transport(repo, false, async ({ run, target }) => {
    await run(['fetch', '--no-tags', '--no-recurse-submodules', '--', target.url, `${ref}:refs/heads/incoming`], readError)
    const commit = stripLF(await run(['rev-parse', '--verify', 'refs/heads/incoming^{commit}']))
    if (!oid.test(commit)) reject(readError)
    check()
    const dir = join(repo.root, '.git'), tracking = 'refs/remotes/origin/' + name
    directRef(dir, tracking)
    await git(['update-ref', '--no-deref', tracking, commit])
    if (update) {
      if (await branch(git) !== name || await head(git) !== original || await status(git)) reject('本地分支或工作区已变化')
      directRef(dir, ref)
      await git(['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', '--no-edit', commit], '无法快进，请核对分支历史和工作区')
    }
    return { branch: name, commit, head: await head(git), message: update ? '已按仅快进策略拉取' : '已抓取同名分支' }
  })
}

async function local({ git, root, dir }: Repo, operation: string, message?: string) {
  if (operation === 'status') {
    const changes = records(await status(git)).map(line => ({ index: line[0], worktree: line[1], path: line.slice(3) }))
    return { changes, branch: stripLF(await git(['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '尚无提交')) }
  }
  if (operation === 'diff') {
    async function stats(staged: boolean) {
      const out = await git(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=dirty', '--numstat', '-z', ...(staged ? ['--cached'] : []), '--'])
      return records(out).map(line => {
        const [added, deleted, ...path] = line.split('\t')
        return { added, deleted, path: path.join('\t') }
      })
    }
    return { staged: await stats(true), unstaged: await stats(false) }
  }
  if (operation === 'log') {
    const out = await git(['log', '-30', '--no-show-signature', '--format=%H%x09%cI', '--'])
    return { commits: out.trim().split('\n').map(line => {
      const [commit, date] = line.split('\t')
      if (!oid.test(commit)) reject('无法解析提交记录')
      return { commit, date }
    }) }
  }
  if (operation !== 'commit' || !message?.trim() || message.length > 2000 || message.includes('\0')) reject('请提供提交说明')
  if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'].some(f => existsSync(join(dir, f)))) reject('请先在本机处理未完成的 Git 操作')
  directRef(join(root, '.git'), 'refs/heads/' + await branch(git))
  await git(['commit', '--no-gpg-sign', '--file=-'], '提交失败，请核对已暂存内容和本机 Git 身份', message)
  return { commit: await head(git), message: '已提交暂存区' }
}

const parameters: Record<string, string[]> = {
  status: [], diff: ['tree'], log: [], commit: ['message', 'tree', 'expected'], fetch: ['tree', 'expected'], pull: ['tree', 'expected'],
  'push-preview': ['target', 'tree', 'expected'], push: ['target', 'token', 'tree', 'expected'], 'cancel-preview': ['token'],
  snapshot: ['tree'], history: ['tree', 'offset', 'focus'], revision: ['tree', 'id'],
  patch: ['tree', 'id', 'path', 'group'], stage: ['tree', 'paths', 'expected'], unstage: ['tree', 'paths', 'expected'],
  'add-tree': ['branch', 'path', 'start'], 'remove-tree': ['path', 'head', 'identity'],
}
type PushPreview = { key: string; token: string; expires: number; plan: Plan }

async function snapshot(main: Repo, repo: Repo): Promise<GitSnapshot> {
  const files = await changes(repo.git)
  const trees = await listWorktrees(main.root, main.git, async (path, dir) => {
    if (path === repo.path) return files.length
    if (path === main.root) return (await changes(main.git)).length
    return (await changes((await inspect(main.root, path, dir)).git)).length
  })
  const active = trees.find(t => t.path === repo.path)
  if (!active || active.unavailable) reject('工作树已变化，请刷新')
  return { trees, active, changes: files, refs: await references(repo.git), ...await historyPage(repo.git, active.head, 0) }
}

async function matchHead(git: Git, expected: { branch: string | null; head: string | null }) {
  const ref = await git(['symbolic-ref', '-q', '--no-recurse', 'HEAD']).catch(() => '')
  const id = await git(['rev-parse', '-q', '--verify', 'HEAD']).catch(() => '')
  if (!expected || expected.branch !== (stripLF(ref).replace(/^refs\/heads\//, '') || null) ||
      expected.head !== (stripLF(id) || null)) reject('分支或提交已变化，请刷新工作区')
}

export function mountProjectGit(app: Express, db: DatabaseSync) {
  const previews = new Map<number, PushPreview>()
  const busy = new Set<string>()
  function project(id: number, choice?: ResourceChoice) {
    const resource = selectResource(db, id, choice)
    if (!resource) reject('请先登记项目并选择资源')
    return resource
  }
  app.post('/api/projects/:id/git/:operation', async (req, res) => {
    const id = Number(req.params.id), op = req.params.operation
    if (!/^[1-9]\d*$/.test(req.params.id) || !Number.isSafeInteger(id)) return res.status(400).send('请先登记项目')
    if (!req.is('application/json') || !req.body || typeof req.body !== 'object' || Array.isArray(req.body)) return res.status(400).send('需要明确的项目操作')
    const { resource, ...input } = req.body
    const selected = project(id, resource)
    if (!resource && (selected.revision !== 1 || db.prepare('SELECT 1 FROM project_resources WHERE projectId=? AND removed=1').get(id))) {
      return res.status(409).send('项目资源已变更，请核对资源编号和修订后再执行 Git 操作')
    }
    const { path } = selected
    if (busy.has(path)) return res.status(409).send('项目正在执行 Git 操作，请稍后核对结果')
    busy.add(path)
    try {
      if (!Object.hasOwn(parameters, op)) reject('不支持该 Git 操作')
      if (Object.keys(input).some(k => !parameters[op].includes(k))) reject('不允许强推、额外引用或其他参数')
      if (op === 'cancel-preview') {
        const ticket = previews.get(id)
        if (!ticket || ticket.token !== input.token) reject('预览不存在或已失效，未取消其他预览')
        previews.delete(id)
        return res.json({ message: '已取消预览' })
      }
      let ticket: PushPreview | undefined
      if (op === 'push' && ('token' in input || typeof input.target !== 'string')) {
        ticket = previews.get(id)
        if (!ticket || 'target' in input || input.token !== ticket.token || ticket.expires <= Date.now()) {
          reject('请重新预览推送，原预览缺失、已失效或已使用')
        }
        previews.delete(id)
      }
      if (op === 'push-preview') previews.delete(id)
      const rootKey = repository(path)
      const main = await inspect(path)
      if ('tree' in input && typeof input.tree !== 'string') reject('请选择本机工作树')
      const linked = input.tree !== undefined && input.tree !== path ? await selectWorktree(path, main.git, input.tree) : undefined
      const repo = linked ? await inspect(path, linked.path, linked.dir) : main
      const key = JSON.stringify([selected.id, selected.revision, rootKey, linked?.key])
      if (ticket && ticket.key !== key) reject(changed)
      const check = () => {
        if (project(id, selected).path !== path || repository(path) !== rootKey) reject('项目仓库已变化，请重新核对')
        if (linked && (identity(linked.path) !== treeId || identity(linked.dir) !== dirId)) reject(changed)
      }
      const treeId = linked && identity(linked.path), dirId = linked && identity(linked.dir)
      const { git } = repo
      if (op === 'snapshot') return res.json(await snapshot(main, repo))
      if (op === 'history') {
        const current = await git(['rev-parse', '--verify', 'HEAD']).catch(() => '')
        return res.json(await historyPage(git, stripLF(current) || null, input.offset, input.focus))
      }
      if (op === 'revision') return res.json(await historyChanges(git, await visibleCommit(git, input.id)))
      if (op === 'patch') {
        if (!['unstaged', 'staged', 'untracked', 'history'].includes(input.group) || typeof input.path !== 'string') reject('请选择变更文件')
        const commit = input.group === 'history' ? await visibleCommit(git, input.id) : undefined
        return res.json(await patch(git, repo.path, input.path, input.group, commit))
      }
      if (op === 'add-tree') {
        if (typeof input.branch !== 'string' || !input.branch || typeof input.path !== 'string') reject('请填写分支和本地目录')
        const name = await branch(git, input.branch)
        const start = await visibleCommit(git, input.start)
        check()
        return res.json(await addWorktree(path, git, name, input.path, start))
      }
      if (op === 'remove-tree') {
        if (typeof input.path !== 'string' || typeof input.identity !== 'string' || typeof input.head !== 'string' || !oid.test(input.head)) reject('请选择要移除的工作树')
        check()
        await removeWorktree(path, git, input.path, input.head, input.identity)
        return res.json({ message: '已移除工作树，保留分支' })
      }
      if (input.expected !== undefined || op === 'stage' || op === 'unstage') await matchHead(git, input.expected)
      if (op === 'stage' || op === 'unstage') {
        if (!Array.isArray(input.paths) || !input.paths.length || input.paths.some((p: unknown) => typeof p !== 'string')) reject('请选择文件')
        check()
        await stage(git, input.paths, op === 'unstage')
        return res.json({ message: op === 'stage' ? '已暂存' : '已撤销暂存' })
      }
      if (op === 'push-preview') {
        if (typeof input.target !== 'string') reject('请核对目标分支')
        const preview = await transport(repo, true, remote => plan(repo, remote, input.target))
        const token = crypto.randomUUID(), expires = Date.now() + 300_000
        previews.set(id, { key, token, expires, plan: preview })
        const { source, target, commit, url, base, pending } = preview
        return res.json({ source, target, commit, url, base, pending, token, expires })
      }
      if (op === 'push') {
        return res.json(await transport(repo, true, async remote => {
          const selected = ticket?.plan ?? await plan(repo, remote, input.target)
          const result = await push(repo, remote, selected, () => {
            check()
            if (ticket && ticket.expires <= Date.now()) reject('预览已过期，请重新预览')
          })
          return { ...result, branch: selected.target }
        }))
      }
      if (op === 'fetch' || op === 'pull') return res.json(await fetchBranch(repo, op === 'pull', check))
      check()
      return res.json(await local(repo, op, typeof input.message === 'string' ? input.message : undefined))
    } catch (error) {
      return res.status(400).send(error instanceof Refusal ? error.message : '无法核对仓库或执行 Git 操作，请检查本机配置')
    } finally { busy.delete(path) }
  })
}
