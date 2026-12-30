import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { openApfsStorage, prepareApfsStorage } from '../src/apfs-storage.ts'
import { openWorkspace } from '../src/development.ts'
import { forkHistory } from '../src/versions.ts'

const mac = { skip: process.platform !== 'darwin', timeout: 20000 }
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'apfs-test-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'data'), project = join(root, 'project')
  await mkdir(dir)
  await mkdir(project)
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, {
    cwd: project, encoding: 'utf8', timeout: 5000, env: { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
  })
  git('init', '-q', '--template=')
  await writeFile(join(project, 'file'), 'staged')
  await writeFile(join(project, '.env.local'), 'secret')
  git('add', '.')
  await writeFile(join(project, 'file'), 'dirty')
  await writeFile(join(project, '.gitignore'), 'ignored\n')
  await writeFile(join(project, 'ignored'), 'ignored')
  await writeFile(join(project, 'new'), 'new')
  return { dir, project, git }
}

test('APFS 首次副本取实际文件和未忽略的新文件，排除私有文件并保留原暂存区', mac, async t => {
  const { dir, project, git } = await fixture(t)
  const copy = await openApfsStorage(dir, crypto.randomUUID(), project)
  t.after(() => copy.close())
  assert.deepEqual((await readdir(copy.work)).sort(), ['.gitignore', 'file', 'new'])
  assert.equal(await readFile(join(copy.work, 'file'), 'utf8'), 'dirty')
  assert.equal(await readFile(join(copy.work, 'new'), 'utf8'), 'new')
  assert.equal(git('show', ':file'), 'staged')
  assert.deepEqual((await copy.snapshot()).files, [])
})

test('首次工作区遵循全局与默认 XDG 忽略文件，不导入宿主环境或遗漏跟踪文件', mac, async t => {
  const { dir, project, git } = await fixture(t)
  const previous = process.env
  process.env = { ...previous, HOME: dir, XDG_CONFIG_HOME: join(dir, 'xdg') }
  delete process.env.GIT_CONFIG_GLOBAL
  t.after(() => { process.env = previous })
  await mkdir(join(dir, 'xdg/git'), { recursive: true })
  await writeFile(join(dir, 'xdg/git/ignore'), 'new\nfile\n')
  await writeFile(join(dir, 'my excludes'), 'private-note\nfile\n')
  await writeFile(join(project, 'private-note'), 'secret')
  for (const custom of [false, true]) {
    if (custom) await writeFile(join(dir, '.gitconfig'), '[core]\nexcludesFile = ~/my excludes\n')
    const box = await openWorkspace(dir, crypto.randomUUID(), project)
    t.after(() => box.close())
    assert.deepEqual((await box.list('.')).trim().split('\n').sort(), ['.gitignore', 'file', custom ? 'new' : 'private-note'])
    assert.equal(await box.read('file'), 'dirty')
    assert.equal(git('show', ':file'), 'staged')
    assert.deepEqual(await box.command('test "$HOME" = "$PWD" && test -z "$XDG_CONFIG_HOME$GIT_CONFIG_GLOBAL"'), { code: 0, text: '' })
    await box.close()
  }
})

test('同一快照并发三份：独立增改删、改名和二进制差异，关闭后仍可按版本接续', mac, async t => {
  const { dir, project, git } = await fixture(t)
  const pixel = Buffer.from([0, 255, 128])
  await writeFile(join(project, 'pixel'), pixel)
  await writeFile(join(project, 'old'), 'rename me')
  const first = await openApfsStorage(dir, crypto.randomUUID(), project)
  const start = await first.snapshot()
  await first.close()
  const durable = await readdir(dir)
  await writeFile(join(project, 'file'), 'host')
  const open = async (revision = start) => {
    const copy = await openApfsStorage(dir, crypto.randomUUID(), project, revision)
    t.after(() => copy.close())
    return copy
  }
  const [a, b, untouched] = await Promise.all([open(), open(), open()])
  async function edit(work: string, name: string, value: number) {
    await writeFile(join(work, 'file'), name)
    await writeFile(join(work, 'added'), name)
    await rm(join(work, 'new'))
    await rename(join(work, 'old'), join(work, name))
    await writeFile(join(work, 'pixel'), Buffer.from([0, value]))
  }
  await Promise.all([edit(a.work, 'left', 1), edit(b.work, 'right', 2)])
  const [left, right, original] = await Promise.all([a.snapshot(), b.snapshot(), untouched.snapshot()])
  assert.deepEqual(left.files, ['added', 'file', 'left', 'new', 'old', 'pixel'])
  assert.deepEqual(right.files, ['added', 'file', 'new', 'old', 'pixel', 'right'])
  assert.deepEqual(original, start)
  assert.equal(await readFile(join(untouched.work, 'file'), 'utf8'), 'dirty')
  assert.deepEqual(await readFile(join(untouched.work, 'pixel')), pixel)
  assert.equal(await readFile(join(project, 'file'), 'utf8'), 'host')
  assert.equal(git('show', ':file'), 'staged')
  assert.deepEqual(await readFile(join(project, 'pixel')), pixel)
  await a.close()
  await assert.rejects(readdir(a.work), { code: 'ENOENT' })
  assert.deepEqual(await b.snapshot(), right)
  await Promise.all([b.close(), untouched.close()])
  assert.deepEqual(await readdir(dir), durable)
  await rm(project, { recursive: true })
  const [one, two, baseline] = await Promise.all([open(left), open(right), open()])
  assert.deepEqual(await one.snapshot(), left)
  assert.deepEqual(await two.snapshot(), right)
  assert.deepEqual(await baseline.snapshot(), start)
  assert.equal(await readFile(join(one.work, 'left'), 'utf8'), 'rename me')
  assert.deepEqual(await readFile(join(two.work, 'pixel')), Buffer.from([0, 2]))
  await assert.rejects(readFile(join(one.work, 'new')), { code: 'ENOENT' })
})

test('项目属性不能转码：基线、修改和分叉版本重开保持实际字节', mac, async t => {
  const { dir, project } = await fixture(t)
  await writeFile(join(project, '.gitattributes'), '* text eol=lf ident\n')
  const original = Buffer.from('first\r\n$Id$\r\n')
  await writeFile(join(project, 'file'), original)
  const id = crypto.randomUUID()
  const first = await openApfsStorage(dir, id, project)
  t.after(() => first.close())
  const base = await first.snapshot()
  const changed = Buffer.from('next\r\n$Id$\r\n')
  await writeFile(join(first.work, 'file'), changed)
  const saved = await first.snapshot()
  await first.close()
  const { root } = await forkHistory(dir, saved, id)
  const fork = { root, base: saved.tree, tree: saved.tree, files: [], patch: '' }
  for (const revision of [base, saved, fork]) {
    const copy = await openApfsStorage(dir, crypto.randomUUID(), project, revision)
    t.after(() => copy.close())
    assert.deepEqual(await readFile(join(copy.work, 'file')), revision === base ? original : changed)
    assert.deepEqual(await copy.snapshot(), revision)
    await copy.close()
  }
})

// Darwin sys/attr.h: request ATTR_CMN_RETURNED_ATTRS + ATTR_CMNEXT_CLONEID.
// Unlike file size, the kernel clone ID distinguishes a clone from a fresh checkout.
function cloneIds(paths: string[]) {
  return execFileSync('/usr/bin/python3', ['-I', '-S', '-c', `
import ctypes, os, struct, sys
lib = ctypes.CDLL(None, use_errno=True)
attrs = struct.pack('HHIIIII', 5, 0, 0x80000000, 0, 0, 0, 0x100)
for path in sys.argv[1:]:
    buf = ctypes.create_string_buffer(32)
    if lib.getattrlist(os.fsencode(path), attrs, buf, len(buf), 0x20):
        raise OSError(ctypes.get_errno(), path)
    mask, clone = struct.unpack_from('=IQ', buf.raw, 20)
    assert mask & 0x100 and clone
    print(clone)
`, ...paths], { timeout: 5000, encoding: 'utf8' }).trim().split('\n')
}

test('单独准备固定基线；三份并发副本与后开副本共享 APFS 克隆标识', mac, async t => {
  const { dir, project } = await fixture(t)
  await writeFile(join(project, 'large'), crypto.getRandomValues(new Uint8Array(65536)))
  const prepared = await prepareApfsStorage(dir, crypto.randomUUID(), project)
  t.after(() => prepared.close())
  const open = async () => {
    const copy = await openApfsStorage(dir, crypto.randomUUID(), project, prepared.revision)
    t.after(() => copy.close())
    return copy
  }
  const copies = await Promise.all([open(), open(), open()])
  await prepared.close()
  await writeFile(join(copies[0].work, 'file'), 'edited')
  const later = await open()
  assert.equal(await readFile(join(later.work, 'file'), 'utf8'), 'dirty')
  const ids = cloneIds([...copies, later].map(copy => join(copy.work, 'large')))
  t.diagnostic(`APFS clone IDs: ${ids.join(', ')}`)
  assert.equal(new Set(ids).size, 1)
})

test('基线保留 Git 跟踪的可执行位和文件名中的制表符', mac, async t => {
  const { dir, project, git } = await fixture(t)
  await chmod(join(project, 'file'), 0o755)
  git('add', '--chmod=+x', 'file')
  await writeFile(join(project, 'image\t01'), 'bytes')
  const copy = await openApfsStorage(dir, crypto.randomUUID(), project)
  t.after(() => copy.close())
  assert.ok((await stat(join(copy.work, 'file'))).mode & 0o100)
  assert.equal(await readFile(join(copy.work, 'image\t01'), 'utf8'), 'bytes')
})

test('存储路径不可用时明确报告 APFS 存储错误；错误版本不能复用或破坏活动基线', mac, async t => {
  const { dir, project } = await fixture(t)
  const id = crypto.randomUUID()
  await assert.rejects(openApfsStorage(join(dir, 'missing'), id, project), /APFS 存储.*ENOENT/)
  await assert.rejects(openApfsStorage(dir, '../invalid', project), /标识无效/)
  const copy = await openApfsStorage(dir, id, project)
  t.after(() => copy.close())
  const revision = await copy.snapshot()
  const before = await readdir(dir)
  for (const field of ['tree', 'base']) {
    const bad = { ...revision, [field]: '0'.repeat(40) }
    await assert.rejects(openApfsStorage(dir, crypto.randomUUID(), project, bad), /APFS 存储.*(接续版本|基准不匹配)/)
    assert.deepEqual(await readdir(dir), before)
    assert.deepEqual(await copy.snapshot(), revision)
  }
})
