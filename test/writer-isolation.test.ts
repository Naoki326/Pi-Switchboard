import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { launch, prepare, sessionFile, waitRun } from './fixture.ts'
import { macosSandbox } from '../src/macos-sandbox.ts'

function copies(dir: string) {
  return readdirSync(dir).filter(name => name.startsWith('apfs-')).map(name => join(dir, name, 'work'))
    .filter(work => existsSync(join(work, 'version.txt')))
}

test('宿主退出后旧工具仍能写旧目录，不能打开新副本、会话与业务库', {
  skip: process.platform !== 'darwin', timeout: 35000,
}, async t => {
  let turns = 0
  const app = await launch(undefined, { preload: new URL('./held-keeper.mjs', import.meta.url),
    async beforeReply() { if (++turns === 3) await new Promise(() => {}) } })
  const release = join(app.dir, 'release-keeper')
  t.after(async () => { writeFileSync(release, ''); await app.close() })
  const config = await prepare(app)
  writeFileSync(join(app.project, 'private.txt'), '隔离测试')
  await app.request('/tasks', { ...config, goal: '接续阶段写入' })
  const { id } = await app.request('/tasks/1/runs', { agentId: 1, requestId: 'old' })
  const before = await waitRun(app, id, () => turns === 3)
  const session = sessionFile(app.dir, before.sessionId!)
  const original = readFileSync(session)
  const [old] = copies(app.dir)
  assert.ok(old)
  const box = await macosSandbox(old, process.execPath)
  const tool = box.command(`node -e '
    const fs = require("fs")
    fs.writeFileSync("ready", "")
    const wait = new Int32Array(new SharedArrayBuffer(4))
    while (!fs.existsSync("targets")) Atomics.wait(wait, 0, 0, 30)
    fs.writeFileSync("version.txt", "迟到的旧改动")
    for (const path of JSON.parse(fs.readFileSync("targets"))) {
      try { fs.closeSync(fs.openSync(path, "r+")); console.log("opened") }
      catch (error) { console.log(error.code) }
    }
  '`, undefined, 18)
  t.after(() => tool.catch(() => {}))
  await t.waitFor(() => assert.ok(existsSync(join(old, 'ready'))))
  await app.close()
  const disconnected = performance.now()
  let resume!: () => void
  const next = await launch(app.dir, { async beforeReply() {
    if (!resume) await new Promise<void>(resolve => { resume = resolve })
  } })
  t.after(next.close)
  const retry = await next.request(`/runs/${id}/retry`, { requestId: 'restore' })
  const active = await waitRun(next, retry.id, () => !!resume)
  const fresh = copies(app.dir).filter(dir => dir !== old)
  assert.ok(fresh.length)
  const targets = [...fresh.map(dir => join(dir, 'version.txt')), session, join(app.dir, 'board.sqlite')]
  writeFileSync(join(old, 'targets'), JSON.stringify(targets))
  const result = await tool
  assert.equal(result.code, 0, result.text)
  const attempts = result.text.trim().split('\n')
  assert.equal(attempts.length, targets.length)
  for (const attempt of attempts) assert.match(attempt, /^(EPERM|EACCES)$/)
  assert.equal(readFileSync(join(old, 'version.txt'), 'utf8'), '迟到的旧改动')
  for (const dir of fresh) assert.equal(readFileSync(join(dir, 'version.txt'), 'utf8'), '阶段甲')
  const released = performance.now()
  writeFileSync(release, '')
  await t.waitFor(() => assert.ok(!existsSync(old)), { timeout: 5000, interval: 10 })
  t.diagnostic(JSON.stringify({ heldAfterExitMs: released - disconnected, releaseToCopyRemovalMs: performance.now() - released, deniedOpens: attempts }))
  assert.notEqual(active.sessionId, before.sessionId)
  resume()
  const done = await waitRun(next, retry.id, r => r.status === 'succeeded')
  assert.equal(done.output, '阶段甲')
  assert.deepEqual(readFileSync(session), original)
  assert.equal((await waitRun(next, id, () => true)).status, 'interrupted')
})
