import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { MergeConflict, prepareMerge } from '../src/release-merge.ts'
import type { Revision } from '../src/model.ts'

type Entries = Record<string, string | Buffer>

// Only fixture Git writes an index, under its private history directory.
function fixture(t: TestContext) {
  const scratch = resolve('.scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const root = fs.mkdtempSync(join(scratch, 'release-merge-'))
  t.after(() => {
    fs.rmSync(root, { recursive: true })
    assert.ok(!fs.existsSync(root))
  })
  const project = join(root, 'project')
  const dir = join(project, 'private-data')
  const store = join(dir, 'development', 'first')
  const stage = join(root, 'stage')
  fs.mkdirSync(stage)
  fs.mkdirSync(store, { recursive: true })
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  function git(args: string[], input?: Buffer | string) {
    return execFileSync('git', args, { cwd: root, env, input, encoding: 'utf8' }).trim()
  }
  git(['--git-dir=' + store, '--work-tree=' + root, 'init', '-q', '--template='])
  const history = (...args: string[]) => ['--git-dir=' + store, ...args]
  function tree(entries: Entries, mode = '100644') {
    git(history('read-tree', '--empty'))
    for (const [name, data] of Object.entries(entries)) {
      const id = git(history('hash-object', '--stdin', '-w'), data)
      git(history('update-index', '--add', '--cacheinfo', mode, id, name))
    }
    return git(history('write-tree'))
  }
  function revision(base: Entries, delivery: Entries, mode?: string): Revision {
    return { root: 'first', base: tree(base), tree: tree(delivery, mode), files: ['../fake'], patch: 'not a patch' }
  }
  function write(entries: Entries) {
    for (const [name, data] of Object.entries(entries)) {
      const path = join(project, name)
      fs.mkdirSync(dirname(path), { recursive: true })
      fs.writeFileSync(path, data)
    }
  }
  const prepare = (rev: Revision) => prepareMerge(project, dir, rev, stage)
  const text = (name: string, from = project) => fs.readFileSync(join(from, name), 'utf8')
  return { root, project, dir, store, stage, git, revision, write, prepare, text }
}

test('完整暂存脏源码；按全量树三方合并，不依赖索引、报告路径、补丁或 Git 驱动', async t => {
  const { root, project, stage, git, revision, write, prepare, text } = fixture(t)
  git(['init', '-q', '--template=', project])
  const base = { 'src/a.ts': 'one\ntwo\nthree\n', gone: 'local deletion', same: 'before' }
  const rev = revision(base, { ...base, 'src/a.ts': 'one\ntwo\nagent\n', same: 'already applied' })
  write({ 'src/a.ts': 'staged', '.gitignore': 'dist/\n' })
  git(['-C', project, 'add', 'src/a.ts'])
  const index = fs.readFileSync(join(project, '.git/index'))
  const trap = `echo trap > "${join(root, 'trap').replaceAll('\\', '/')}"`
  write({
    'src/a.ts': 'local\ntwo\nthree\n', same: 'already applied', 'new file': 'untracked',
    'dist/out': 'ignored', '.env.local': 'private', 'private-data/board.sqlite': 'secret',
    '.git/info/exclude': 'cache\n', cache: 'ignored', '.gitattributes': '*.ts filter=trap merge=trap\n',
    '.git/hooks/post-index-change': `#!/bin/sh\n${trap}\n`,
  })
  fs.chmodSync(join(project, '.git/hooks/post-index-change'), 0o755)
  for (const key of ['filter.trap.clean', 'filter.trap.smudge', 'merge.trap.driver', 'core.fsmonitor']) {
    git(['-C', project, 'config', key, trap])
  }
  const plan = await prepare(rev)
  assert.deepEqual(plan.files, ['src/a.ts'])
  assert.deepEqual(fs.readdirSync(stage).sort(), ['.gitattributes', '.gitignore', 'new file', 'same', 'src'])
  assert.equal(text('src/a.ts', stage), 'local\ntwo\nagent\n')
  assert.equal(text('new file', stage), 'untracked')
  assert.equal(text('src/a.ts'), 'local\ntwo\nthree\n')
  const same = fs.statSync(join(project, 'same')).ino
  fs.writeFileSync(join(stage, 'src/a.ts'), 'modified by validation')
  await plan.apply()
  assert.equal(text('src/a.ts'), 'local\ntwo\nagent\n')
  assert.equal(fs.statSync(join(project, 'same')).ino, same)
  assert.equal(text('new file'), 'untracked')
  assert.equal(text('dist/out'), 'ignored')
  assert.equal(text('private-data/board.sqlite'), 'secret')
  assert.deepEqual(fs.readFileSync(join(project, '.git/index')), index)
  await plan.rollback()
  assert.equal(text('src/a.ts'), 'local\ntwo\nthree\n')
  assert.deepEqual(fs.readFileSync(join(project, '.git/index')), index)
  assert.ok(!fs.existsSync(join(root, 'trap')))
  write({ '.git/index': 'unreadable index' })
  await plan.apply()
  assert.equal(text('.git/index'), 'unreadable index')
})

test('迁回原项目的交付从宿主固定的共同祖先合并，包含尚未上线的前置素材', async t => {
  const { git, store, revision, prepare, text, stage } = fixture(t)
  const first = revision({}, { 'art.webp': 'art', 'page.ts': 'first' })
  const second = revision({ 'art.webp': 'art', 'page.ts': 'first' }, { 'art.webp': 'art', 'page.ts': 'second' })
  git(['--git-dir=' + store, 'update-ref', 'refs/snapshots/publish-base', first.base])
  const plan = await prepare(second)
  assert.deepEqual(plan.files, ['art.webp','page.ts'])
  assert.equal(text('art.webp',stage), 'art')
  assert.equal(text('page.ts',stage), 'second')
})

test('无宿主仓库也支持二进制增删改、空文件和回滚，保留无关后续写入', async t => {
  const { project, stage, revision, write, prepare, text } = fixture(t)
  const old = Buffer.from([255, 0, 10, 13, 1])
  const data = Buffer.from([0, 254, 10, 0, 13, 127])
  const base = { '旧.bin': old, replace: old }
  write({ ...base, 'unrelated': 'original' })
  const plan = await prepare(revision(base, { 'new/deep/a.bin': data, replace: data, empty: '' }))
  assert.deepEqual(plan.files.sort(), ['empty', 'new/deep/a.bin', 'replace', '旧.bin'])
  for (const from of [stage, project]) {
    if (from === project) await plan.apply()
    assert.ok(!fs.existsSync(join(from, '旧.bin')))
    assert.deepEqual(fs.readFileSync(join(from, 'new/deep/a.bin')), data)
    assert.deepEqual(fs.readFileSync(join(from, 'replace')), data)
    assert.equal(text('empty', from), '')
  }
  write({ unrelated: 'new edit' })
  await plan.rollback()
  assert.equal(text('unrelated'), 'new edit')
  assert.ok(!fs.existsSync(join(project, 'new')))
  assert.ok(!fs.existsSync(join(project, 'empty')))
  for (const name of Object.keys(base)) assert.deepEqual(fs.readFileSync(join(project, name)), old)
})

test('暂存目录可位于数据区；拒绝非空目录，重查时不把验证产物导入源码', async t => {
  const { project, dir, stage, revision, write, prepare, text } = fixture(t)
  const rev = revision({}, { a: 'delivered' })
  fs.writeFileSync(join(stage, 'existing'), 'keep')
  await assert.rejects(prepare(rev), /为空/)
  assert.equal(text('existing', stage), 'keep')
  const nested = fs.mkdtempSync(join(dir, 'stage-'))
  write({ b: 'local' })
  const plan = await prepareMerge(project, dir, rev, nested)
  assert.deepEqual(fs.readdirSync(nested).sort(), ['a', 'b'])
  fs.writeFileSync(join(nested, 'output'), 'build result')
  await plan.apply()
  assert.equal(text('a'), 'delivered')
  assert.ok(!fs.existsSync(join(project, 'output')))
})

test('拒绝同段、二进制、新增和删除冲突，不写入宿主或暂存目录', async t => {
  const { project, stage, revision, write, prepare, text } = fixture(t)
  write({ a: 'local' })
  for (const rev of [
    revision({ a: 'initial' }, { a: 'delivered' }), revision({ a: 'old\0' }, { a: 'new\0' }),
    revision({}, { a: 'new' }), revision({ a: 'old' }, {}), revision({ b: 'old' }, { b: 'new' }),
  ]) await assert.rejects(prepare(rev), /冲突/)
  assert.equal(text('a'), 'local')
  assert.ok(!fs.existsSync(join(project, 'b')))
  assert.deepEqual(fs.readdirSync(stage), [])
})

test('合并草稿包含全部冲突的三方上下文和干净变更，不允许直接发布', async t => {
  const { stage, revision, write, prepare, text } = fixture(t)
  const base = { a: 'base\n', remove: 'old' }
  const rev = revision(base, { a: 'delivery\n', extra: 'delivered', added: 'theirs\n' })
  write({ ...base, a: 'local\n', added: 'ours\n', '.env': 'secret' })
  let marked = ''
  await assert.rejects(prepare(rev), error => {
    assert.ok(error instanceof MergeConflict)
    assert.deepEqual(error.paths, ['a', 'added'])
    assert.ok(!error.draft.original.has('.env'))
    const changes = new Map(error.draft.changes.map(c => [c.name,c.after?.data.toString()]))
    assert.equal(changes.get('extra'), 'delivered')
    assert.ok(changes.has('remove') && !changes.get('remove'))
    marked = changes.get('a')!
    assert.match(marked, /SWITCHBOARD_CURRENT\nlocal\n.*SWITCHBOARD_BASE\nbase\n.*\ndelivery\n.*SWITCHBOARD_DELIVERY/)
    return true
  })
  assert.equal(text('a'), 'local\n')
  assert.deepEqual(fs.readdirSync(stage), [])
  await assert.rejects(prepare(revision(base, { a: marked })), /未解决的合并标记/)
})

test('宿主复核过的合并结果只适用于指定交付、文件和当前内容，不改原始交付', async t => {
  const { dir, write, revision, stage, text, prepare } = fixture(t)
  const rev = revision({ a: 'old' }, { a: 'delivery' })
  write({ a: 'local' })
  await assert.rejects(prepare(rev), /合并冲突/)
  const key = createHash('sha256').update('a\0local').digest('hex')
  const folder = join(dir, 'resolutions', rev.base, rev.tree)
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(join(folder, key), 'local + delivery')
  await assert.rejects(prepare(revision({ a: 'old' }, { a: 'other' })), /合并冲突/)
  write({ a: 'local edited' })
  await assert.rejects(prepare(rev), /合并冲突/)
  write({ a: 'local' })
  const plan = await prepare(rev)
  assert.equal(text('a', stage), 'local + delivery')
  await plan.apply()
  assert.equal(text('a'), 'local + delivery')
  await plan.rollback()
  assert.equal(text('a'), 'local')
})

test('apply 复查完整预检快照，包括新增、删除和未参与合并的文件', async t => {
  const { project, revision, write, prepare, text } = fixture(t)
  write({ a: 'old', b: 'old' })
  const plan = await prepare(revision({ a: 'old' }, { a: 'new' }))
  write({ b: 'new' })
  await assert.rejects(plan.apply(), /变化/)
  fs.unlinkSync(join(project, 'b'))
  await assert.rejects(plan.apply(), /变化/)
  write({ b: 'old', c: 'untracked' })
  await assert.rejects(plan.apply(), /变化/)
  await plan.rollback()
  assert.equal(text('a'), 'old')
  assert.equal(text('c'), 'untracked')
})

test('中途写入失败只回滚已经写入的文件；后来的编辑不覆盖，其他文件继续恢复', async t => {
  const { project, revision, write, prepare, text } = fixture(t)
  const old = { a: 'old', b: 'old', c: 'old', d: 'old' }
  write(old)
  const plan = await prepare(revision(old, { b: 'new', c: 'new', d: 'new' }))
  const rename = fs.renameSync
  const fault = t.mock.method(fs, 'renameSync', (src: string, dest: string) => {
    if (dest === join(project, 'd')) throw Error('disk error')
    rename(src, dest)
  })
  await assert.rejects(plan.apply(), /disk error/)
  fault.mock.restore()
  assert.equal(text('b'), 'new')
  assert.equal(text('c'), 'new')
  assert.equal(text('d'), 'old')
  write({ a: 'recreated', c: 'later', d: 'new' })
  await assert.rejects(plan.rollback(), /变化/)
  assert.equal(text('a'), 'recreated')
  assert.equal(text('b'), 'old')
  assert.equal(text('c'), 'later')
  assert.equal(text('d'), 'new')
  assert.ok(!fs.readdirSync(project).some(name => name.startsWith('.merge-')))
})

test('拒绝私有路径、自定义数据目录、忽略项、链接对象和无效版本定位', async t => {
  const { revision, write, prepare, stage } = fixture(t)
  write({ '.gitignore': 'ignored/\n' })
  for (const name of ['.switchboard/db', 'sub/.ENV.local', '.npmrc', 'keys/a.pem', 'x/auth.json', '.pi/config',
    '.scratch/log', '.ssh/settings', 'private-data/board.sqlite', 'ignored/new']) {
    await assert.rejects(prepare(revision({}, { [name]: 'forbidden' })), /私有|忽略/)
  }
  await assert.rejects(prepare(revision({}, { link: '../outside' }, '120000')), /链接/)
  const rev = revision({}, { good: 'ok' })
  await assert.rejects(prepare({ ...rev, root: '../outside' }), /路径/)
  await assert.rejects(prepare({ ...rev, tree: '--help' }), /版本/)
  assert.deepEqual(fs.readdirSync(stage), [])
})

test('即使 Linux 历史对象含有宿主非法的路径，也不能写入元数据或越界', async t => {
  const { root, store, stage, git, revision, prepare } = fixture(t)
  const rev = revision({}, {})
  const hash = (kind: string, input: Buffer) => git(['--git-dir=' + store, 'hash-object', '-w', '-t', kind, '--literally', '--stdin'], input)
  const blob = Buffer.from(hash('blob', Buffer.from('no')), 'hex')
  for (const name of ['../outside', '..\\outside', '.git/config', 'file:stream', 'sub/.Git/hooks/post-checkout']) {
    const tree = hash('tree', Buffer.concat([Buffer.from(`100644 ${name}\0`), blob]))
    await assert.rejects(prepare({ ...rev, tree }), /路径/)
  }
  assert.ok(!fs.existsSync(join(root, 'outside')))
  assert.deepEqual(fs.readdirSync(stage), [])
})

test('回滚不删除被换掉的新目录、同内容新文件或经由链接访问的文件', async t => {
  const { project, root, revision, prepare, text } = fixture(t)
  const plan = await prepare(revision({}, { 'new/file': 'added', 'other/file': 'added' }))
  await plan.apply()
  fs.renameSync(join(project, 'new'), join(root, 'old-dir'))
  fs.mkdirSync(join(project, 'new'))
  fs.writeFileSync(join(project, 'new/file'), 'added')
  fs.renameSync(join(project, 'other'), join(root, 'linked'))
  fs.symlinkSync(join(root, 'linked'), join(project, 'other'), 'junction')
  await assert.rejects(plan.rollback(), /变化.*链接|链接.*变化/)
  assert.equal(text('new/file'), 'added')
  assert.equal(text('linked/file', root), 'added')
})

test('宿主目录链接不得把新增文件引到项目外；预检后替换也拒绝', async t => {
  const { project, root, revision, prepare } = fixture(t)
  const outside = join(root, 'outside')
  const link = join(project, 'src')
  fs.mkdirSync(outside)
  const rev = revision({}, { 'src/a': 'new' })
  const plan = await prepare(rev)
  fs.symlinkSync(outside, link, 'junction')
  await assert.rejects(plan.apply())
  assert.ok(!fs.existsSync(join(outside, 'a')))
  await assert.rejects(prepareMerge(project, join(project, 'private-data'), rev, fs.mkdtempSync(join(root, 'check-'))))
})
