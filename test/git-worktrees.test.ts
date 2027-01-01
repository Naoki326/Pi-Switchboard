import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Refusal, type Git } from '../src/git-workbench.ts'
import { addWorktree, listWorktrees, removeWorktree, selectWorktree } from '../src/git-worktrees.ts'

function fixture(t: TestContext) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'switchboard-worktrees-')))
  t.after(() => {
    rmSync(home, { recursive: true, force: true })
    assert.ok(!existsSync(home))
  })
  const root = join(home, 'main'), path = join(home, '副本 with spaces'), common = join(root, '.git')
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0' }
  function raw(cwd: string, ...args: string[]) {
    return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trimEnd()
  }
  const main = (...args: string[]) => raw(root, ...args)
  const git: Git = async (args, failure, input) => {
    try {
      return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0',
        '-c', 'maintenance.auto=false', '-c', 'submodule.recurse=false', ...args],
      { cwd: root, env: { ...env, GIT_DIR: common }, encoding: 'utf8', stdio: 'pipe', input })
    } catch (cause) { throw new Refusal(failure, { cause }) }
  }
  raw(home, 'init', '-q', '-b', 'main', '--template=', root)
  main('config', 'user.name', 'Fixture')
  main('config', 'user.email', 'fixture@example.invalid')
  writeFileSync(join(root, 'file'), 'base\n')
  writeFileSync(join(root, '.gitignore'), '*.private\n')
  main('add', '.')
  main('commit', '-qm', 'base')
  const head = main('rev-parse', 'HEAD')
  const create = () => main('worktree', 'add', '-q', '-b', 'feature', path, head)
  return { home, root, path, common, head, git, raw, main, create }
}

test('首项主库；分离、锁定、丢失和状态读取失败的树互不阻塞', async t => {
  const { root, home, path, head, main, git, create } = fixture(t)
  create()
  const gone = join(home, 'gone'), broken = join(home, 'broken')
  main('worktree', 'lock', '--reason', 'test\nbranch refs/heads/not-real', path)
  for (const target of [gone, broken]) main('worktree', 'add', '-q', '--detach', target, head)
  renameSync(gone, gone + '-moved')
  const read: string[] = []
  const trees = await listWorktrees(root, git, async p => {
    read.push(p)
    if (p === broken) throw new Error('status failed')
    return p === root ? 3 : 1
  })
  assert.deepEqual(trees[0], { path: root, head, branch: 'main', changes: 3 })
  const feature = trees.find(w => w.path === path)!
  assert.match(feature.identity!, /^[a-f0-9]{64}$/)
  assert.deepEqual(feature, { path, head, branch: 'feature', changes: 1, locked: true, identity: feature.identity })
  for (const target of [gone, broken]) {
    const tree = trees.find(w => w.path === target)
    assert.equal(tree?.branch, null)
    assert.equal(tree?.changes, null)
    assert.equal(tree?.unavailable, true)
  }
  assert.deepEqual(read.sort(), [root, path, broken].sort())
})

test('新分支使用指定起点，已有分支不重置；检出和删除不碰主库暂存区，保留分支', async t => {
  const { root, home, path, head, main, git, raw } = fixture(t)
  writeFileSync(join(root, 'file'), 'next\n')
  main('commit', '-qam', 'next')
  const next = main('rev-parse', 'HEAD')
  main('branch', 'old', head)
  writeFileSync(join(root, 'file'), 'staged\n')
  main('add', 'file')
  const other = join(home, 'nested', 'tree')
  mkdirSync(path)
  for (const [branch, target, start] of [['old', path, next], ['feature/new', other, head]]) {
    assert.deepEqual(await addWorktree(root, git, branch, target, start), { path: target })
    assert.equal(raw(target, 'branch', '--show-current'), branch)
    assert.equal(raw(target, 'rev-parse', 'HEAD'), head)
    assert.equal(readFileSync(join(target, 'file'), 'utf8'), 'base\n')
    assert.equal(raw(target, 'status', '--porcelain'), '')
    const selected = await selectWorktree(root, git, target)
    assert.equal(selected.dir, realpathSync.native(raw(target, 'rev-parse', '--absolute-git-dir')))
    assert.equal(selected.key, (await selectWorktree(root, git, target)).key)
    await removeWorktree(root, git, target, head)
    assert.ok(!existsSync(target))
    assert.equal(main('rev-parse', 'refs/heads/' + branch), head)
  }
  assert.equal(main('show', ':file'), 'staged')
  assert.equal(main('rev-parse', 'HEAD'), next)
})

test('禁止用主库、独立开发副本、未登记 gitfile 和伪造的双向关联作为工作树', async t => {
  const { root, home, path, common, git, raw, create, head } = fixture(t)
  create()
  const agent = join(home, 'agent'), fake = join(home, 'external')
  raw(home, 'init', '-q', '--template=', agent)
  mkdirSync(fake)
  const file = join(path, '.git'), original = readFileSync(file)
  writeFileSync(join(fake, '.git'), original)
  for (const target of [root, agent, fake, home, path + '-wrong']) {
    await assert.rejects(selectWorktree(root, git, target), Refusal)
    await assert.rejects(removeWorktree(root, git, target, head), Refusal)
  }
  const { dir } = await selectWorktree(root, git, path)
  renameSync(file, file + '-original') // Git for Windows marks .git hidden.
  writeFileSync(file, 'gitdir: ' + common + '\n')
  await assert.rejects(selectWorktree(root, git, path), Refusal)
  const seen: string[] = []
  await listWorktrees(root, git, async p => seen.push(p))
  assert.deepEqual(seen, [root])
  writeFileSync(file, original)
  writeFileSync(join(dir, 'commondir'), join(agent, '.git') + '\n')
  await assert.rejects(selectWorktree(root, git, path), Refusal)
  writeFileSync(join(dir, 'commondir'), '../..\n')
  writeFileSync(join(dir, 'gitdir'), join(path, 'wrong') + '\n')
  await assert.rejects(selectWorktree(root, git, path), Refusal)
})

test('拒绝用目录链接替换已登记路径或 Git 私有管理目录', async t => {
  const { root, path, git, create } = fixture(t)
  create()
  const { dir } = await selectWorktree(root, git, path)
  for (const target of [path, dir]) {
    const moved = target + '-moved'
    renameSync(target, moved)
    symlinkSync(moved, target, 'junction')
    await assert.rejects(selectWorktree(root, git, path), Refusal)
    rmSync(target)
    renameSync(moved, target)
    assert.ok((await selectWorktree(root, git, path)).key)
  }
})

test('创建前拒绝相对路径、链接、非空目录和悬空分支别名，保留原文件', async t => {
  const { root, home, path, git, head, main } = fixture(t)
  mkdirSync(path)
  const file = join(path, 'keep.private'), link = join(home, 'link')
  writeFileSync(file, 'keep')
  symlinkSync(path, link, 'junction')
  for (const target of ['relative', path, join(link, 'new'), join(root, '.git', 'new')]) {
    await assert.rejects(addWorktree(root, git, 'new', target, head), Refusal)
  }
  assert.equal(readFileSync(file, 'utf8'), 'keep')
  main('symbolic-ref', 'refs/heads/alias', 'refs/heads/missing')
  await assert.rejects(addWorktree(root, git, 'alias', join(home, 'new'), head), Refusal)
  assert.equal(main('for-each-ref', '--format=%(refname)'), 'refs/heads/main')
})

test('登记后出现同名文件也不覆盖', async t => {
  const { root, path, git, head } = fixture(t)
  const file = join(path, 'file')
  const competing: Git = async args => {
    const output = await git(args)
    if (args.includes('add')) writeFileSync(file, 'local')
    return output
  }
  await assert.rejects(addWorktree(root, competing, 'new', path, head), /已登记，但未完成检出/)
  assert.equal(readFileSync(file, 'utf8'), 'local')
})

test('检出前核对条件配置，不执行项目钩子或仅在新分支生效的过滤器', async t => {
  const { root, home, path, common, git, main } = fixture(t)
  writeFileSync(join(root, '.gitattributes'), 'file filter=custom\n')
  main('add', '.')
  main('commit', '-qm', 'attribute')
  const start = main('rev-parse', 'HEAD'), marker = join(home, 'executed')
  const command = `echo unexpected > '${marker.replaceAll('\\', '/')}'`
  const hooks = join(common, 'hooks')
  mkdirSync(hooks)
  for (const hook of ['post-checkout', 'reference-transaction']) writeFileSync(join(hooks, hook), `#!/bin/sh\n${command}\n`, { mode: 0o755 })
  const config = join(home, 'conditional')
  main('config', '--file', config, 'filter.custom.smudge', command)
  main('config', 'includeIf.onbranch:conditional.path', config.replaceAll('\\', '/'))
  await addWorktree(root, git, 'plain', join(home, 'plain'), start)
  await assert.rejects(addWorktree(root, git, 'conditional', path, start), /过滤命令/)
  main('config', 'includeIf.gitdir:**/worktrees/special.path', config.replaceAll('\\', '/'))
  await assert.rejects(addWorktree(root, git, 'special', join(home, 'special'), start), /过滤命令/)
  assert.ok(!existsSync(marker))
  assert.ok(!existsSync(join(path, 'file')))
})

test('不能删除锁定、提交不符、未跟踪、忽略、已修改、隐藏改动或已暂存的工作树', async t => {
  const { root, path, git, head, main, raw, create } = fixture(t)
  create()
  const remove = () => removeWorktree(root, git, path, head)
  main('worktree', 'lock', path)
  await assert.rejects(remove(), /锁定/)
  main('worktree', 'unlock', path)
  await assert.rejects(removeWorktree(root, git, path, '0'.repeat(40)), /变化/)
  for (const name of ['new', 'ignored.private']) {
    const file = join(path, name)
    writeFileSync(file, 'local')
    await assert.rejects(remove(), /未跟踪/)
    assert.equal(readFileSync(file, 'utf8'), 'local')
    rmSync(file)
  }
  const file = join(path, 'file')
  writeFileSync(file, 'modified\n')
  await assert.rejects(remove(), /改动/)
  raw(path, 'update-index', '--assume-unchanged', 'file')
  assert.equal(raw(path, 'status', '--porcelain'), '')
  await assert.rejects(remove(), /改动/)
  raw(path, 'update-index', '--no-assume-unchanged', 'file')
  raw(path, 'add', 'file')
  await assert.rejects(remove(), /改动/)
  assert.equal(raw(path, 'show', ':file'), 'modified')
})

test('不递归检出子模块，不删除未初始化 gitlink 目录里的本地文件', async t => {
  const { root, path, git, head, main } = fixture(t)
  main('update-index', '--add', '--cacheinfo', `160000,${head},sub`)
  main('commit', '-qm', 'gitlink')
  main('config', 'submodule.recurse', 'true')
  const start = main('rev-parse', 'HEAD')
  await addWorktree(root, git, 'feature', path, start)
  assert.ok(!existsSync(join(path, 'sub', '.git')))
  const file = join(path, 'sub', 'private')
  writeFileSync(file, 'keep')
  await assert.rejects(removeWorktree(root, git, path, start), /改动/)
  assert.equal(readFileSync(file, 'utf8'), 'keep')
})

test('删除前重核身份，路径、分支及提交相同也不能移除被替换的工作树', async t => {
  const { root, path, git, head, create } = fixture(t)
  create()
  const original = await selectWorktree(root, git, path)
  const swap: Git = async args => {
    const output = await git(args)
    if (args.includes('status')) {
      renameSync(path, path + '-old')
      mkdirSync(path)
      writeFileSync(join(path, '.git'), readFileSync(join(path + '-old', '.git')))
      writeFileSync(join(path, 'file'), 'base\n')
    }
    return output
  }
  await assert.rejects(removeWorktree(root, swap, path, head), /变化/)
  assert.notEqual((await selectWorktree(root, git, path)).key, original.key)
  assert.ok(existsSync(path))
})
