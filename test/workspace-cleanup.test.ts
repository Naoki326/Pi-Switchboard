import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { linuxRuntime } from '../src/linux-runtime.ts'
import { openWorkspaceDirectory } from '../src/workspace-cleanup.ts'

const target = { skip: !['linux', 'win32'].includes(process.platform), timeout: 20000 }

async function fixture() {
  const { start, run } = await linuxRuntime(process.cwd())
  const exists = async (path: string) => {
    try { await run('/usr/bin/test', '-e', path); return true }
    catch (error) {
      if ((error as { code: number }).code === 1) return false
      throw error
    }
  }
  return { start, run, exists }
}

test('创建者直接退出：只回收它的副本，不跟随副本中的链接，也不动并行工作', target, async t => {
  const { start, run, exists } = await fixture()
  const active = await openWorkspaceDirectory(start)
  t.after(active.close)
  const file = active.temp + '/work/keep'
  await run('/usr/bin/touch', file)
  const owner = spawn(process.execPath, ['--input-type=module', '-e', `
    import { linuxRuntime } from './src/linux-runtime.ts'
    import { openWorkspaceDirectory } from './src/workspace-cleanup.ts'
    const { start } = await linuxRuntime(process.cwd())
    const { temp } = await openWorkspaceDirectory(start)
    process.stdout.write(temp)
    process.stdin.resume().once('end', () => process.exit(0)) // no close(), no finally
  `], { stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(() => { owner.stdin.end() })
  const exit = once(owner, 'exit')
  const [path] = await Promise.race([once(owner.stdout, 'data'), exit.then(() => { throw Error('创建者未就绪') })])
  const temp = path.toString()
  assert.match(temp, /^\/var\/tmp\/switchboard\.[a-f0-9-]{36}$/)
  await run('/usr/bin/ln', '-s', active.temp, temp + '/work/link')
  assert.ok(await exists(temp + '/work/link/work/keep'))
  owner.stdin.end()
  assert.equal((await exit)[0], 0)
  const deadline = Date.now() + 5000
  while (await exists(temp)) {
    assert.ok(Date.now() < deadline, `父进程退出后仍有副本：${temp}`)
    await delay(50, undefined, { signal: t.signal })
  }
  assert.ok(await exists(file))
})

test('工作区关闭等待仍在使用目录的命令，共享锁允许并行', target, async t => {
  const { start, run, exists } = await fixture()
  const box = await openWorkspaceDirectory(start)
  const users = [box.start(['/usr/bin/cat']), box.start(['/usr/bin/cat'])]
  t.after(() => {
    for (const user of users) user.stdin.end()
    return box.close()
  })
  for (const user of users) {
    user.stdin.write('ready')
    await once(user.stdout, 'data')
  }
  await assert.rejects(run('/usr/bin/flock', '--exclusive', '--nonblock', box.temp, '/usr/bin/true'), { code: 1 })
  const closed = box.close()
  const exit = once(users[0], 'close')
  users[0].stdin.end()
  await exit
  assert.ok(await exists(box.temp + '/work'))
  users[1].stdin.end()
  await closed
  assert.equal(await exists(box.temp), false)
})

test('同名目录创建失败不接管，根目录换成链接或其他目录后拒绝清理', target, async t => {
  const { start, run, exists } = await fixture()
  const other = await openWorkspaceDirectory(start)
  t.after(other.close)
  const legacy = other.temp + '/work/unmarked'
  await run('/usr/bin/mkdir', legacy)
  await run('/usr/bin/mkdir', legacy + '/work')
  await assert.rejects(openWorkspaceDirectory(args => start([...args.slice(0, -1), legacy])))
  assert.ok(await exists(legacy + '/work'))

  for (const link of [true, false]) {
    const box = await openWorkspaceDirectory(start)
    const moved = other.temp + '/work/moved-' + link
    await run('/usr/bin/mv', box.temp, moved)
    // A link back to the original would pass an inode-only check.
    if (link) await run('/usr/bin/ln', '-s', moved, box.temp)
    else await run('/usr/bin/mv', legacy, box.temp)
    try {
      await assert.rejects(box.close(), /工作区目录已被替换/)
      assert.ok(await exists(moved + '/work'))
      assert.ok(await exists(box.temp + '/work'))
    } finally {
      if (link) await run('/usr/bin/unlink', box.temp)
      else await run('/usr/bin/mv', box.temp, legacy)
    }
  }
})
