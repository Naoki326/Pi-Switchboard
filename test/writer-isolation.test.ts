import assert from 'node:assert/strict'
import { existsSync, lstatSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { launch, prepare, waitRun } from './fixture.ts'
import { macosSandbox } from '../src/macos-sandbox.ts'

function hostFile(dir: string, run: { id: string; sessionId: string | null }) {
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  try {
    const row = db.prepare(`SELECT h.file FROM session_handoffs h JOIN runs r ON r.id=h.owner
      AND r.file=h.file AND r.sessionId=h.sessionId WHERE h.kind='run' AND r.id=? AND h.sessionId=?`).get(run.id, run.sessionId)
    assert.ok(row && typeof row.file === 'string')
    return row.file
  } finally { db.close() }
}

function entries(file: string, sessionId: string | null) {
  const stat = lstatSync(file)
  assert.ok(stat.isFile() && stat.nlink === 1)
  const [header, ...branch] = readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
  assert.equal(header.type, 'session')
  assert.equal(header.id, sessionId)
  return branch
}

function copies(dir: string) {
  return readdirSync(dir).filter(name => name.startsWith('apfs-')).map(name => join(dir, name, 'work'))
    .filter(work => existsSync(join(work, 'version.txt')))
}

test('宿主退出后旧工具仍能写旧目录，不能打开新副本、会话与业务库', {
  skip: process.platform !== 'darwin', timeout: 35000,
}, async t => {
  let turns = 0
  let hold = false
  const preload = new URL('./held-keeper.mjs', import.meta.url)
  const app = await launch(undefined, { preload,
    async beforeReply() { if (hold && ++turns === 3) await new Promise(() => {}) } })
  const release = join(app.dir, 'release-keeper')
  t.after(async () => { writeFileSync(release, ''); await app.close() })
  const config = await prepare(app)
  writeFileSync(join(app.project, 'private-A.txt'), '隔离测试')
  writeFileSync(join(app.project, 'private.txt'), '中断前私有内容')
  writeFileSync(join(app.project, 'version.txt'), '初始版本')
  await app.request('/tasks', { ...config, goal: '接续私有尝试' })
  const seed = await app.request('/tasks/1/runs', { agentId: 1, requestId: 'seed' })
  const saved = await waitRun(app, seed.id, r => r.status === 'succeeded')
  const session = hostFile(app.dir, saved)
  const prefix = entries(session, saved.sessionId)
  assert.equal(prefix.at(-1).customType, 'switchboard.run')
  assert.equal(prefix.at(-1).data, seed.id)
  const original = readFileSync(session)
  assert.match(original.toString(), /隔离测试/)

  // The host freezes the reclaimed branch. The in-flight attempt writes only inside Pi.
  hold = true
  const { id } = await app.request('/tasks/1/runs', {
    agentId: 1, requestId: 'old', sourceRunId: seed.id, question: '工作目标：接续阶段写入',
  })
  const before = await waitRun(app, id, () => turns === 3)
  assert.equal(before.sessionMode, 'resume')
  assert.equal(before.sessionId, saved.sessionId)
  assert.deepEqual(readFileSync(session), original)
  assert.equal(hostFile(app.dir, before), session)
  const record = join(app.dir, 'pi-session')
  const oldPi = readFileSync(record, 'utf8')
  const branch = entries(oldPi, before.sessionId)
  assert.deepEqual(branch.slice(0, prefix.length), prefix)
  assert.ok(branch.some(e => e.customType === 'switchboard.attempt' && e.data.id === id))
  assert.match(readFileSync(oldPi, 'utf8'), /中断前私有内容/)

  // APFS also retains the unmodified baseline; only the writable copy contains 阶段甲.
  const previous = copies(app.dir)
  const writers = previous.filter(dir => readFileSync(join(dir, 'version.txt'), 'utf8') === '阶段甲')
  assert.equal(writers.length, 1)
  const [old] = writers
  const box = await macosSandbox(old, process.execPath)
  const stop = new AbortController()
  const tool = box.command(`node -e '
    const fs = require("fs")
    const wait = new Int32Array(new SharedArrayBuffer(4))
    for (const phase of ["original", "retry", "saved"]) {
      while (!fs.existsSync(phase)) Atomics.wait(wait, 0, 0, 30)
      if (phase === "retry") fs.writeFileSync("version.txt", "迟到的旧改动")
      for (const path of JSON.parse(fs.readFileSync(phase))) {
        try { fs.closeSync(fs.openSync(path, "r+")); console.log("opened") }
        catch (error) { console.log(error.code) }
      }
      fs.writeFileSync(phase + ".done", "")
    }
  '`, stop.signal, 18)
  t.after(async () => { stop.abort(); await tool.catch(() => {}) })
  let expected = 0
  async function probe(phase: string, targets: string[]) {
    const inodes = () => targets.map(path => {
      const stat = lstatSync(path, { bigint: true })
      assert.ok(stat.isFile())
      return stat.ino
    })
    const present = inodes()
    assert.equal(new Set(present).size, targets.length)
    writeFileSync(join(old, 'targets'), JSON.stringify(targets))
    renameSync(join(old, 'targets'), join(old, phase))
    await t.waitFor(() => assert.ok(existsSync(join(old, phase + '.done'))))
    assert.deepEqual(inodes(), present)
    t.diagnostic(JSON.stringify({ phase, targets, inodes: present.map(String) }))
    expected += targets.length
  }
  await probe('original', [session, oldPi])
  await app.close()
  const disconnected = performance.now()
  await t.waitFor(() => assert.ok(!existsSync(oldPi)), { timeout: 5000, interval: 10 })
  assert.deepEqual(readFileSync(session), original)
  let resume!: () => void
  const next = await launch(app.dir, { preload, async beforeReply() {
    if (!resume) await new Promise<void>(resolve => { resume = resolve })
  } })
  t.after(next.close)
  const retry = await next.request(`/runs/${id}/retry`, { requestId: 'restore' })
  const active = await waitRun(next, retry.id, () => !!resume)
  const livePi = readFileSync(record, 'utf8')
  const rebuilt = entries(livePi, active.sessionId)
  assert.ok(rebuilt.some(e => e.customType === 'switchboard.attempt' && e.data.id === retry.id))
  assert.doesNotMatch(readFileSync(livePi, 'utf8'), /隔离测试|中断前私有内容/)
  const fresh = copies(app.dir).filter(dir => !previous.includes(dir))
  assert.ok(fresh.length)
  await probe('retry', [...fresh.map(dir => join(dir, 'version.txt')), session, livePi, join(app.dir, 'board.sqlite')])
  assert.equal(readFileSync(join(old, 'version.txt'), 'utf8'), '迟到的旧改动')
  for (const dir of fresh) assert.equal(readFileSync(join(dir, 'version.txt'), 'utf8'), '阶段甲')
  assert.notEqual(active.sessionId, before.sessionId)
  assert.equal(active.sessionMode, 'rebuild')
  resume()
  const done = await waitRun(next, retry.id, r => r.status === 'succeeded')
  assert.equal(done.output, '阶段甲')
  assert.equal(done.sessionId, active.sessionId)
  const current = hostFile(app.dir, done)
  const latest = entries(current, done.sessionId)
  assert.deepEqual(latest.slice(0, rebuilt.length), rebuilt)
  assert.equal(latest.at(-1).customType, 'switchboard.run')
  assert.equal(latest.at(-1).data, retry.id)
  assert.equal(new Set([session, oldPi, livePi, current]).size, 4)
  assert.ok(!existsSync(livePi))
  const restored = readFileSync(current)
  assert.doesNotMatch(restored.toString(), /隔离测试|中断前私有内容/)
  await probe('saved', [session, current])
  const result = await tool
  assert.equal(result.code, 0, result.text)
  const attempts = result.text.trim().split('\n')
  assert.equal(attempts.length, expected)
  for (const attempt of attempts) assert.match(attempt, /^(EPERM|EACCES)$/)
  const released = performance.now()
  writeFileSync(release, '')
  await t.waitFor(() => assert.ok(!existsSync(old)), { timeout: 5000, interval: 10 })
  t.diagnostic(JSON.stringify({ heldAfterExitMs: released - disconnected, releaseToCopyRemovalMs: performance.now() - released, deniedOpens: attempts }))
  assert.deepEqual(readFileSync(current), restored)
  assert.deepEqual(readFileSync(session), original)
  assert.equal((await waitRun(next, id, () => true)).status, 'interrupted')
})
