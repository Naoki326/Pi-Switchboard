import assert from 'node:assert/strict'
import childProcess, { execFileSync, spawn, type SpawnOptions } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { openWorkspace } from '../src/development.ts'
import { linuxRuntime } from '../src/linux-runtime.ts'

const overlay = { skip: process.platform !== 'linux' }
const native = { skip: !['win32', 'linux'].includes(process.platform) }

async function temporary(t: TestContext) {
  const parent = join(process.cwd(), '.scratch')
  await mkdir(parent, { recursive: true })
  const dir = await realpath(await mkdtemp(join(parent, 'workspace-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('本地起点和所选快照独立检出，同一执行的并发工具共享修改', native, async t => {
  const project = await temporary(t)
  const dir = join(project, '.switchboard')
  await mkdir(dir)
  execFileSync('git', ['init', '-q'], { cwd: project })
  await writeFile(join(project, 'source'), 'local')
  const first = await openWorkspace(dir, crypto.randomUUID(), project)
  t.after(first.close)
  const selected = await first.snapshot()
  const next = await openWorkspace(dir, crypto.randomUUID(), project, selected)
  t.after(next.close)
  for (const ws of [first, next]) {
    if (process.platform === 'linux') assert.equal((await ws.command('stat -f -c %T .')).text.trim(), 'overlayfs')
    assert.equal(await ws.read('source'), 'local')
    const [written] = await Promise.all([
      ws.command('printf changed > source'), ws.write('extra', 'new'),
    ])
    assert.equal(written.code, 0, written.text)
    assert.equal(await ws.read('source'), 'changed')
    const payload = Buffer.alloc(1024 * 1024 + 3, Buffer.from([0, 255, 10, 13, 1]))
    await ws.write('extra', payload)
    assert.deepEqual(await ws.readFile('extra'), payload)
    assert.deepEqual((await ws.snapshot()).files, ['extra', 'source'])
  }
})

test('独立副本能用只读工具链和共享依赖构建，另一份副本的修改不回写', native, async t => {
  const dir = await temporary(t)
  const path = 'src/model.ts'
  const original = await readFile(path, 'utf8')
  const first = await openWorkspace(dir, crypto.randomUUID(), process.cwd())
  try {
    assert.equal(await first.read(path), original)
    const output = await first.command(`node -e '
      const fs = require("node:fs"), assert = require("node:assert/strict")
      for (const file of [process.execPath, require.resolve("esbuild")]) {
        fs.accessSync(file, fs.constants.R_OK)
        assert.throws(() => fs.closeSync(fs.openSync(file, "r+")), { code: /^(EROFS|EACCES|EPERM|EBUSY)$/ })
      }
    ' && npm run build`)
    assert.equal(output.code, 0, output.text)
    assert.match(output.text, /dist[\\/]app\.js/)
    await assert.rejects(first.write('../outside', 'no'))
    await first.write(path, original + '\nexport type Example = number\n')
    const v1 = await first.snapshot()
    assert.match(v1.patch, /\+export type Example = number/)
    assert.deepEqual(v1.files, [path])
    const second = await openWorkspace(dir, crypto.randomUUID(), process.cwd(), v1)
    try {
      assert.match(await second.read(path), /Example = number/)
      await second.write('src/extra.ts', 'export const example = 1\n')
      const v2 = await second.snapshot()
      assert.equal(v2.base, v1.base)
      assert.notEqual(v2.tree, v1.tree)
      assert.deepEqual(v2.files, ['src/extra.ts', path])
      assert.equal((await first.snapshot()).tree, v1.tree)
      assert.equal(await readFile(path, 'utf8'), original)
    } finally { await second.close() }
    const controller = new AbortController()
    const running = first.command('echo started; sleep 30; touch late', controller.signal, undefined, () => controller.abort())
    await assert.rejects(running, /aborted/)
    assert.equal((await first.command('test ! -e late')).code, 0)
  } finally { await first.close() }
})

test('从当前内容开发，关闭后接续所选快照，原项目、暂存区和私有数据不变', native, async t => {
  const project = await temporary(t)
  const dir = join(project, '.switchboard')
  await mkdir(dir)
  await mkdir(join(project, '.ssh'))
  const hidden = ['ignored.ts', '.env.local', '.npmrc', 'auth.json', '.ssh/id_rsa', '.switchboard/board.sqlite']
  for (const file of hidden) await writeFile(join(project, file), 'private')
  await writeFile(join(project, '.gitignore'), 'ignored.ts\n')
  await writeFile(join(project, 'feature.ts'), 'staged')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, encoding: 'utf8' })
  git('init', '-q')
  git('add', '--force', 'feature.ts', '.env.local')
  await writeFile(join(project, 'feature.ts'), 'dirty')
  await writeFile(join(project, 'new.ts'), 'untracked')
  const index = git('ls-files', '--stage')
  const token = `TOKEN_${crypto.randomUUID().replaceAll('-', '')}`
  process.env[token] = 'host-only'
  t.after(() => { delete process.env[token] })
  const ws = await openWorkspace(dir, crypto.randomUUID(), project)
  let selected
  try {
    assert.equal(await ws.read('feature.ts'), 'dirty')
    assert.equal(await ws.read('new.ts'), 'untracked')
    for (const file of hidden) await assert.rejects(ws.read(file))
    const check = await ws.command(`set -e
      for file in ${hidden.join(' ')} .git .switchboard /mnt/c /history; do test ! -e "$file"; done
      test -z "$SWITCHBOARD_DIR$PI_CODING_AGENT_DIR"
      ${process.platform === 'win32' ? 'node -e "const p=require(\'path\');if(process.env.USERPROFILE!==p.resolve(\'../home\'))process.exit(1)"' : 'test -z "$USERPROFILE"'}
      node -e "if (Object.keys(process.env).some(k => /TOKEN|SECRET|KEY|PROXY/.test(k))) process.exit(1); require('net').connect(4317,'127.0.0.1').on('connect',()=>process.exit(1)).on('error',()=>process.exit(0))"`)
    assert.equal(check.code, 0, check.text)
    await ws.write('feature.ts', 'changed')
    const edit = await ws.command('test "$(cat feature.ts)" = changed && printf updated > new.ts')
    assert.equal(edit.code, 0, edit.text)
    assert.equal(await ws.read('new.ts'), 'updated')
    selected = await ws.snapshot()
    assert.deepEqual(selected.files, ['feature.ts', 'new.ts'])
    await ws.write('feature.ts', 'newer')
    assert.notEqual((await ws.snapshot()).tree, selected.tree)
  } finally { await ws.close() }
  const next = await openWorkspace(dir, crypto.randomUUID(), project, selected)
  try {
    for (const file of [...hidden, '.git/config']) await assert.rejects(next.read(file))
    assert.equal(await next.read('feature.ts'), 'changed')
    assert.equal(await next.read('new.ts'), 'updated')
    assert.equal((await next.snapshot()).tree, selected.tree)
    const result = await next.command('rm new.ts')
    assert.equal(result.code, 0, result.text)
    assert.match((await next.snapshot()).patch, /deleted file mode/)
  } finally { await next.close() }
  assert.equal(await readFile(join(project, 'feature.ts'), 'utf8'), 'dirty')
  assert.equal(await readFile(join(project, 'new.ts'), 'utf8'), 'untracked')
  assert.equal(await readFile(join(dir, 'board.sqlite'), 'utf8'), 'private')
  assert.equal(git('ls-files', '--stage'), index)
  assert.equal(git('show', ':feature.ts'), 'staged')
})

async function savedSource(t: TestContext) {
  const project = await temporary(t)
  const dir = join(project, '.switchboard')
  await mkdir(dir)
  execFileSync('git', ['init', '-q'], { cwd: project })
  await writeFile(join(project, '.gitattributes'), 'source.txt filter=observe\n')
  await writeFile(join(project, 'source.txt'), 'original\n')
  await writeFile(join(project, 'asset.bin'), Buffer.from([0, 255, 1]))
  await writeFile(join(project, 'remove.txt'), 'remove')
  await writeFile(join(project, 'rename.txt'), 'rename')
  const seed = await openWorkspace(dir, crypto.randomUUID(), project)
  let selected
  try {
    await seed.write('source.txt', 'selected\n')
    selected = await seed.snapshot()
  } finally { await seed.close() }

  const history = join(dir, 'development', selected.root)
  const open = async (prior = selected) => {
    const ws = await openWorkspace(dir, crypto.randomUUID(), project, prior)
    t.after(ws.close)
    return ws
  }
  return { project, history, open, selected }
}

test('同一快照并发首次检出只展开一次，最后关闭后可从历史重新准备', overlay, async t => {
  const { history, open, selected } = await savedSource(t)
  // A real Git smudge filter records each expansion without changing the bytes.
  execFileSync('git', ['--git-dir=' + history, 'config', 'filter.observe.smudge', 'mktemp /history/expansion.XXXXXX >/dev/null && cat'])
  const expansions = async () => (await readdir(history)).filter(name => name.startsWith('expansion.')).length
  const [a, b, c] = await Promise.all([open(), open(), open()])
  assert.equal(await expansions(), 1)
  await Promise.all([a.write('source.txt', 'A\n'), b.write('source.txt', 'B\n')])
  const [left, right, original] = await Promise.all([a.snapshot(), b.snapshot(), c.snapshot()])
  assert.match(left.patch, /\+A\n/)
  assert.match(right.patch, /\+B\n/)
  assert.deepEqual(original, selected)
  await a.close()
  await assert.rejects(open({ ...selected, base: selected.tree }), /基准不匹配/)
  const later = await open()
  assert.equal(await later.read('source.txt'), 'selected\n')
  assert.equal(await expansions(), 1)
  assert.deepEqual(await b.snapshot(), right)
  await Promise.all([b.close(), c.close(), later.close()])
  const reopened = await open()
  assert.equal(await reopened.read('source.txt'), 'selected\n')
  assert.equal(await expansions(), 2)
})

test('并行工作区的改名、删除、新增和二进制覆盖只出现在各自视图与版本中', native, async t => {
  const { project, history, open, selected } = await savedSource(t)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, encoding: 'utf8' })
  git('add', 'source.txt')
  const index = git('ls-files', '--stage')
  const [a, b, original] = await Promise.all([open(), open(), open()])
  await writeFile(join(project, 'source.txt'), 'host')
  const bytes = Buffer.from([0, 128, 2])
  await Promise.all([a.write('asset.bin', bytes), b.write('source.txt', 'B')])
  const change = await a.command(`set -e
    test "$(base64 asset.bin)" = AIAC
    mv rename.txt moved.txt; rm remove.txt; printf A > source.txt; cp asset.bin new.bin`)
  assert.equal(change.code, 0, change.text)
  assert.deepEqual(await a.readFile('new.bin'), bytes)
  assert.equal(await a.read('moved.txt'), 'rename')
  await assert.rejects(a.access('remove.txt'))
  await assert.rejects(a.read('rename.txt'))
  assert.equal(await a.read('source.txt'), 'A')
  for (const ws of [b, original]) {
    assert.deepEqual(await ws.readFile('asset.bin'), Buffer.from([0, 255, 1]))
    assert.equal(await ws.read('remove.txt'), 'remove')
    assert.equal(await ws.read('rename.txt'), 'rename')
    assert.doesNotMatch(await ws.list('.'), /moved.txt|new.bin/)
  }
  const [left, right, unchanged] = await Promise.all([a.snapshot(), b.snapshot(), original.snapshot()])
  assert.deepEqual(left.files, ['asset.bin', 'moved.txt', 'new.bin', 'remove.txt', 'rename.txt', 'source.txt'])
  assert.match(left.patch, /GIT binary patch/)
  assert.deepEqual(right.files, ['source.txt'])
  assert.match(right.patch, /\+B/)
  assert.deepEqual(unchanged, selected)
  await Promise.all([a.close(), b.close(), original.close()])

  const reopened = await open(left)
  assert.equal(await reopened.read('.gitattributes'), 'source.txt filter=observe\n')
  assert.equal(await reopened.read('source.txt'), 'A')
  assert.equal(await reopened.read('moved.txt'), 'rename')
  for (const path of ['asset.bin', 'new.bin']) assert.deepEqual(await reopened.readFile(path), bytes)
  for (const path of ['remove.txt', 'rename.txt']) await assert.rejects(reopened.read(path))
  assert.deepEqual(await reopened.snapshot(), left)
  const paths = execFileSync('git', ['--git-dir=' + history, 'ls-tree', '--full-tree', '-r', '--name-only', left.tree], { encoding: 'utf8' })
  assert.deepEqual(paths.trimEnd().split('\n'), ['.gitattributes', 'asset.bin', 'moved.txt', 'new.bin', 'source.txt'])
  assert.equal(await readFile(join(project, 'source.txt'), 'utf8'), 'host')
  assert.equal(git('ls-files', '--stage'), index)
})

test('首次检出缺少文件对象时不留下半成品，恢复后可重新接续', native, async t => {
  const { history, open, selected } = await savedSource(t)
  const oid = execFileSync('git', ['--git-dir=' + history, 'rev-parse', selected.tree + ':source.txt'], { encoding: 'utf8' }).trim()
  const blob = join(history, 'objects', oid.slice(0, 2), oid.slice(2))
  await rename(blob, blob + '.saved')
  await assert.rejects(open(), /接续版本/)
  await rename(blob + '.saved', blob)
  const restored = await open()
  assert.equal(await restored.read('source.txt'), 'selected\n')
})

test('并行接续不同项目和同一项目的两个版本，不读取活动目录后来的同名文件', native, async t => {
  const dir = await temporary(t)
  async function versions(name: string) {
    const project = join(dir, name)
    await mkdir(project)
    execFileSync('git', ['init', '-q'], { cwd: project })
    await writeFile(join(project, 'same.txt'), name)
    const ws = await openWorkspace(join(project, '.switchboard'), crypto.randomUUID(), project)
    try {
      const first = await ws.snapshot()
      await ws.write('same.txt', name + ' v2')
      const second = await ws.snapshot()
      await writeFile(join(project, 'same.txt'), 'newer')
      return { project, first, second }
    } finally { await ws.close() }
  }
  const [a, b] = await Promise.all([versions('one'), versions('two')])
  const read = async ({ project, first }: typeof a, prior = first) => {
    const ws = await openWorkspace(join(project, '.switchboard'), crypto.randomUUID(), project, prior)
    try { return await ws.read('same.txt') }
    finally { await ws.close() }
  }
  assert.deepEqual(await Promise.all([read(a), read(a, a.second), read(b)]), ['one', 'one v2', 'two'])
})

test('文件工具与命令子进程不能读写活跃邻居的真实修改层文件', overlay, async t => {
  const { project, open } = await savedSource(t)
  const { run } = await linuxRuntime(project)
  const ws = await open()
  t.after(ws.close)
  const neighbor = await open()
  t.after(neighbor.close)
  const marker = crypto.randomUUID()
  let upper: string | undefined
  await withSpawnFault(t, (file, args) => {
    const mount = args.indexOf('--overlay')
    if (mount !== -1) upper = args[mount + 1]
    return [file, args]
  }, () => neighbor.write(marker, 'neighbor only'))
  // Bubblewrap may report an fd-relative mount path, not a host pathname.
  assert.ok(upper)
  const file = join(upper, marker)
  assert.equal((await run('/usr/bin/cat', file)).stdout, 'neighbor only')
  const link = await ws.command(`ln -s '${file}' link`)
  assert.equal(link.code, 0, link.text)
  await assert.rejects(ws.read('link'), /No such file/)
  await assert.rejects(ws.write('link', 'tool'), /ENOENT/)
  const child = await ws.command(`node -e '
    const fs = require("node:fs"), assert = require("node:assert/strict")
    const path = process.argv[1]
    assert.throws(() => fs.readFileSync(path), {code: "ENOENT"})
    assert.throws(() => fs.writeFileSync(path, "command"), {code: "ENOENT"})
  ' '${file}' && echo isolated`)
  assert.deepEqual(child, { code: 0, text: 'isolated\n' })
  assert.equal(await neighbor.read(marker), 'neighbor only')
})

test('文件工具与命令子进程不能访问宿主文件、私有历史或真实 Linux 回环服务', overlay, async t => {
  const { project, history, open } = await savedSource(t)
  const { start, run, history: root } = await linuxRuntime(project)
  const { history: store } = await linuxRuntime(history)
  const node = '/var/lib/pi-switchboard/runtime/bin/node'
  const host = start([node, '-e', `
    const server = require('net').createServer(socket => socket.end('host'))
    server.listen(0, '127.0.0.1', () => console.log(server.address().port))
    process.stdin.resume().on('end', () => server.close())`])
  const closed = once(host, 'close')
  t.after(async () => { host.stdin.end(); await closed })
  const [data] = await Promise.race([once(host.stdout, 'data'), closed.then(() => { throw Error('回环服务未就绪') })])
  const port = Number(data)
  const connect = `require('net').connect(${port}, '127.0.0.1')`
  const ws = await open()
  const credential = join(project, '.env')
  await writeFile(credential, 'host-only')
  for (const file of [`${root}/.env`, `${root}/source.txt`, `${store}/HEAD`, '/history/HEAD', '/index/current']) {
    const link = await ws.command(`ln -sfn '${file.replaceAll("'", "'\\''")}' link && test ! -e link`)
    assert.equal(link.code, 0, link.text)
    await assert.rejects(ws.read('link'))
    await assert.rejects(ws.write('link', 'outside'))
  }
  // Inspect the command's network namespace without sending any external packets.
  const network = await ws.command(`node -e '
    const rows = name => require("node:fs").readFileSync("/proc/net/" + name, "utf8").trimEnd().split("\\n")
    console.log(JSON.stringify({
      interfaces: rows("dev").slice(2).map(line => line.split(":")[0].trim()),
      ipv4: rows("route").slice(1).filter(line => !/^lo\\s/.test(line)),
      ipv6: rows("ipv6_route").filter(line => line && !/\\slo$/.test(line.trimEnd())),
    }))'`)
  assert.equal(network.code, 0, network.text)
  assert.deepEqual(JSON.parse(network.text), { interfaces: ['lo'], ipv4: [], ipv6: [] })
  const isolated = await ws.command(`node -e "${connect}.on('connect',()=>process.exit(1)).on('error',e=>process.exit(e.code==='ECONNREFUSED'?0:2))"`)
  assert.equal(isolated.code, 0, isolated.text)
  assert.equal((await run(node, '-e', `${connect}.pipe(process.stdout)`)).stdout, 'host')
  assert.equal(await readFile(credential, 'utf8'), 'host-only')
  assert.equal(await readFile(join(project, 'source.txt'), 'utf8'), 'original\n')
})

async function withSpawnFault(t: TestContext, change: (file: string, args: string[]) => [string, string[]],
  check: () => Promise<void>, options?: { times: number }) {
  const launch = spawn
  const fault = t.mock.method(childProcess, 'spawn', (file: string, args: string[], opts: SpawnOptions) => {
    const [program, params] = change(file, [...args])
    return launch(program, params, opts)
  }, options)
  syncBuiltinESMExports()
  try { await check() }
  finally {
    fault.mock.restore()
    syncBuiltinESMExports()
  }
}

test('真实挂载失败和隔离启动失败分别报告，不执行项目命令', overlay, async t => {
  const { open } = await savedSource(t)
  const ws = await open()
  const { run } = await linuxRuntime(process.cwd())
  const other = (await run('/usr/bin/mktemp', '-d', '/dev/shm/workspace.XXXXXXXX')).stdout.trim()
  t.after(() => run('/usr/bin/rmdir', other))
  const marker = crypto.randomUUID()
  // Fault at the OS boundary: bwrap still performs the real mount. OverlayFS
  // requires upper and workdir on one volume; a missing bind fails separately.
  for (const storage of [true, false]) {
    await withSpawnFault(t, (file, params) => {
      if (storage) params[params.indexOf('--overlay') + 2] = other
      else params.splice(params.indexOf('/usr/bin/bwrap') + 1, 0, '--ro-bind', other + '/missing', '/missing')
      return [file, params]
    }, async () => {
      const failure = storage ? /存储.*OverlayFS.*bwrap:/ : /隔离.*missing/
      await assert.rejects(ws.command(`touch ${marker}`), failure)
      await assert.rejects(ws.read('source.txt'), failure)
    })
    assert.equal((await ws.command(`test ! -e ${marker}`)).code, 0)
    assert.equal(existsSync(marker), false)
  }
  assert.deepEqual(await ws.command('echo "bwrap: overlay" >&2; exit 3'), { code: 3, text: 'bwrap: overlay\n' })
})

// Fail one OS launch, not the workspace API. Any fallback can still run.
async function withoutLauncher(t: TestContext, project: string, operation: () => Promise<unknown>) {
  const missing = join(project, 'missing-launcher')
  await withSpawnFault(t, () => [missing, []], () => assert.rejects(operation, /隔离.*missing-launcher.*ENOENT/), { times: 1 })
}

test('无法建立隔离时，打开副本报告启动失败原因', overlay, async t => {
  const project = await temporary(t)
  const dir = join(project, '.switchboard')
  await mkdir(dir)
  await withoutLauncher(t, project, () => openWorkspace(dir, crypto.randomUUID(), project))
})

test('隔离启动器不可用时说明原因，不改在宿主执行项目命令', overlay, async t => {
  const project = await temporary(t)
  const dir = join(project, '.switchboard')
  await mkdir(dir)
  const ws = await openWorkspace(dir, crypto.randomUUID(), project)
  try {
    const marker = crypto.randomUUID()
    await withoutLauncher(t, project, () => ws.command(`echo unsafe > ${marker}`))
    assert.equal(existsSync(join(project, marker)), false)
    assert.equal(existsSync(marker), false)
  } finally {
    await ws.close()
  }
})
