import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { changes, historyChanges, patch, stage } from '../src/git-changes.ts'
import { reject, Refusal, type Git } from '../src/git-workbench.ts'

function repo(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'switchboard-changes-')), root = join(dir, 'repo')
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    assert.ok(!existsSync(dir))
  })
  mkdirSync(root)
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }
  const run = (args: string[], input?: string) => execFileSync('git', args, {
    cwd: root, env, input, encoding: 'utf8', maxBuffer: 2 ** 20, stdio: 'pipe', windowsHide: true,
  })
  const git: Git = async (args, failure, input) => {
    try { return run(args, input) } catch { reject(failure ?? 'Git 操作失败') }
  }
  run(['init', '-q', '--template=', '-b', 'main'])
  run(['config', 'user.name', 'Test'])
  run(['config', 'user.email', 'test@example.invalid'])
  run(['config', 'core.autocrlf', 'false'])
  const write = (path: string, data: string | Buffer) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), data)
  }
  const commit = () => {
    run(['add', '-A'])
    run(['commit', '-qm', 'revision'])
    return run(['rev-parse', 'HEAD']).trim()
  }
  return { root, write, git, run, commit }
}

test('未出生分支逐文件列出未跟踪项，按原名暂存与撤销，不解释通配符或选项', async t => {
  const { root, git, write, run } = repo(t)
  const names = ['目录/  [ab] 文件 ', '-option']
  if (process.platform === 'win32') names[0] = '目录/  [ab] 文件'
  else names.push(':(exclude)*', 'a\n\tb', 'a\\b')
  for (const name of names) write(name, '第一行\n第二行')
  const other = names[0].replace('[ab]', 'a')
  write(other, 'other')
  const files = await changes(git)
  assert.deepEqual(files.map(f => f.path).sort(), [...names, other].sort())
  assert.ok(files.every(f => f.index === '?' && f.worktree === '?'))
  await assert.rejects(patch(git, root, names[0], 'staged'), Refusal)
  await assert.rejects(stage(git, names, true), Refusal)
  const diff = await patch(git, root, names[0], 'untracked')
  assert.equal(diff.binary, false)
  assert.match(diff.patch, /@@ -0,0 \+1,2 @@\n\+第一行\n\+第二行\n\\ No newline at end of file/)
  await stage(git, names, false)
  assert.deepEqual(run(['ls-files', '-z']).split('\0').filter(Boolean).sort(), names.sort())
  assert.match((await patch(git, root, names[0], 'staged')).patch, /\+第二行/)
  await stage(git, names, true)
  assert.equal(run(['ls-files']), '')
  assert.deepEqual(await changes(git), files)
  assert.equal(readFileSync(join(root, names[0]), 'utf8'), '第一行\n第二行')
})

test('部分暂存分开比较；撤销只恢复所选索引，保留工作区及其他暂存', async t => {
  const { root, git, write, run, commit } = repo(t)
  write('f', 'one\n')
  write('other', 'keep\n')
  commit()
  write('f', 'two\n')
  write('other', 'another\n')
  await stage(git, ['f', 'other'], false)
  write('f', 'three\n')
  assert.deepEqual((await changes(git))[0], { index: 'M', worktree: 'M', path: 'f' })
  assert.match((await patch(git, root, 'f', 'staged')).patch, /@@ -1 \+1 @@\n-one\n\+two\n/)
  assert.match((await patch(git, root, 'f', 'unstaged')).patch, /@@ -1 \+1 @@\n-two\n\+three\n/)
  await stage(git, ['f'], true)
  assert.equal(run(['show', ':f']), 'one\n')
  assert.equal(run(['show', ':other']), 'another\n')
  assert.equal(readFileSync(join(root, 'f'), 'utf8'), 'three\n')
  await assert.rejects(patch(git, root, 'f', 'staged'), Refusal)
  await stage(git, ['f'], false)
  assert.equal(run(['show', ':f']), 'three\n')
})

test('根提交比空树，合并提交只比第一父；改名按删除、新增分别查看', async t => {
  const { root, git, write, run, commit } = repo(t)
  write('old', 'content\n')
  const first = commit()
  assert.deepEqual(await historyChanges(git, first), [{ index: 'A', worktree: ' ', path: 'old' }])
  assert.match((await patch(git, root, 'old', 'history', first)).patch, /@@ -0,0 \+1 @@\n\+content/)
  run(['switch', '-qc', 'side'])
  run(['mv', 'old', 'new'])
  assert.deepEqual(await changes(git), [
    { index: 'A', worktree: ' ', path: 'new' }, { index: 'D', worktree: ' ', path: 'old' },
  ])
  commit()
  run(['switch', '-q', 'main'])
  write('main', 'other change')
  commit()
  run(['merge', '-qm', 'merge', 'side'])
  const id = run(['rev-parse', 'HEAD']).trim()
  assert.deepEqual(await historyChanges(git, id), [
    { index: 'A', worktree: ' ', path: 'new' }, { index: 'D', worktree: ' ', path: 'old' },
  ])
  assert.match((await patch(git, root, 'old', 'history', id)).patch, /-content/)
  assert.match((await patch(git, root, 'new', 'history', id)).patch, /\+content/)
  await assert.rejects(patch(git, root, 'main', 'history', id), Refusal)
})

test('删除后同名重建：暂存删除与未跟踪内容分别可读，撤销删除不覆盖新内容', async t => {
  const { root, git, write, commit } = repo(t)
  write('f', 'old\n')
  commit()
  rmSync(join(root, 'f'))
  await stage(git, ['f'], false)
  write('f', 'new\n')
  assert.match((await patch(git, root, 'f', 'staged')).patch, /-old/)
  assert.match((await patch(git, root, 'f', 'untracked')).patch, /\+new/)
  await stage(git, ['f'], true)
  assert.match((await patch(git, root, 'f', 'unstaged')).patch, /-old\n\+new/)
})

test('拒绝目录、越界、路径表达式、忽略文件和不完整的名单，整批不修改索引', async t => {
  const { root, git, write, run } = repo(t)
  write('.gitignore', 'ignored\n')
  write('ignored', 'secret')
  write('../outside', 'secret')
  write('dir/file', 'inside')
  await assert.rejects(stage(git, [], true), Refusal)
  for (const path of ['', '.', 'dir', 'dir/', './dir/file', '../outside', join(root, 'dir/file'), '.git/config',
    'dir/*', ':(glob)**', 'dir/file\0ignored', 'ignored']) {
    await assert.rejects(stage(git, ['dir/file', path], false), Refusal)
    await assert.rejects(patch(git, root, path, 'untracked'), Refusal)
  }
  assert.equal(run(['ls-files']), '')
})

test('文件变为目录时不能隐式暂存或撤销子文件，差异仅显示指定文件', async t => {
  const { root, git, write, run, commit } = repo(t)
  write('a', 'old\n')
  commit()
  rmSync(join(root, 'a'))
  write('a/b', 'child\n')
  write('a/c', 'sibling\n')
  await assert.rejects(stage(git, ['a/b'], false), Refusal)
  assert.equal(run(['ls-files']), 'a\n')
  await stage(git, ['a'], false)
  assert.equal(run(['ls-files']), '')
  await stage(git, ['a/b'], false)
  assert.equal(run(['ls-files']), 'a/b\n')
  const diff = (await patch(git, root, 'a', 'staged')).patch
  assert.match(diff, /-old/)
  assert.doesNotMatch(diff, /child/)
  await assert.rejects(stage(git, ['a'], true), Refusal)
  await stage(git, ['a', 'a/b'], true)
  assert.equal(run(['ls-files']), 'a\n')
  assert.equal(readFileSync(join(root, 'a/b'), 'utf8'), 'child\n')
  await stage(git, ['a', 'a/b'], false)
  assert.equal(run(['ls-files']), 'a/b\n')
  const id = commit()
  assert.doesNotMatch((await patch(git, root, 'a', 'history', id)).patch, /child|sibling/)
  rmSync(join(root, 'a'), { recursive: true })
  write('a', 'new\n')
  await assert.rejects(stage(git, ['a', 'a/b'], false), Refusal)
  await stage(git, ['a', 'a/b', 'a/c'], false)
  assert.equal(run(['ls-files']), 'a\n')
  await stage(git, ['a', 'a/b'], true)
  assert.equal(run(['ls-files']), 'a/b\n')
})

test('冲突不能被暂存或撤销操作隐式解决', async t => {
  const { root, git, write, run, commit } = repo(t)
  write('f', 'base\n')
  commit()
  run(['switch', '-qc', 'side'])
  write('f', 'side\n')
  commit()
  run(['switch', '-q', 'main'])
  write('f', 'main\n')
  commit()
  assert.throws(() => run(['merge', 'side']))
  const before = run(['ls-files', '-u'])
  assert.ok(before)
  assert.match((await patch(git, root, 'f', 'unstaged')).patch, /^@@ -1 \+1,\d+ @@/m)
  write('another', 'new')
  await assert.rejects(stage(git, ['another', 'f'], false), /冲突/)
  await assert.rejects(stage(git, ['f'], true), /冲突/)
  assert.equal(run(['ls-files', '-u']), before)
  assert.equal(run(['ls-files', '--', 'another']), '')
})

test('二进制、空文件、输出上限和凭据；不运行外部 diff 或 textconv', async t => {
  const { root, git, write, run, commit } = repo(t)
  write('empty', '')
  write('bin', Buffer.from([0, 1, 2]))
  assert.match((await patch(git, root, 'empty', 'untracked')).patch, /new file mode/)
  assert.equal((await patch(git, root, 'bin', 'untracked')).binary, true)
  write('.gitattributes', 'f diff=custom\n')
  write('f', 'one\n')
  const id = commit()
  assert.equal((await patch(git, root, 'bin', 'history', id)).binary, true)
  run(['config', 'diff.external', 'must-not-run'])
  run(['config', 'diff.custom.textconv', 'must-not-run'])
  write('f', 'https://user:FAKE-SECRET@example.invalid/a\nAPI_KEY=FAKE-SECRET\nAuthorization: Bearer FAKE-SECRET\n')
  const text = (await patch(git, root, 'f', 'unstaged')).patch
  assert.match(text, /example.invalid/)
  assert.doesNotMatch(text, /FAKE-SECRET|must-not-run/)
  write('large', 'a'.repeat(2 ** 20))
  await assert.rejects(patch(git, root, 'large', 'untracked'), /1 MiB/)
  await stage(git, ['large'], false)
  await assert.rejects(patch(git, root, 'large', 'staged'), /1 MiB/)
})

test('未跟踪文件在列举后被替换为指向仓库外的链接，不跟随链接', async t => {
  const { root, git, write } = repo(t)
  write('sub/data', 'inside')
  write('../outside/data', 'outside')
  const swapped: Git = async (...args) => {
    const output = await git(...args)
    rmSync(join(root, 'sub'), { recursive: true })
    symlinkSync(join(root, '../outside'), join(root, 'sub'), 'junction')
    return output
  }
  await assert.rejects(patch(swapped, root, 'sub/data', 'untracked'), Refusal)
})
