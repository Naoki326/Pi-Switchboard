import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { parseSkillBlock } from '@earendil-works/pi-coding-agent'
import { registerMethods } from '../src/method-catalog.ts'
import { bindRunMethod } from '../src/team-rounds.ts'
import { calls, launch, prepare, waitRun } from './fixture.ts'

function register(dir: string, version: string) {
  const root = join(dir, 'source')
  mkdirSync(join(root, 'skills/check'), { recursive: true })
  const entry = 'skills/check/SKILL.md'
  writeFileSync(join(root, entry), `---\nname: check\ndescription: 核对\ndisable-model-invocation: true\n---\n核对手册 ${version}`)
  writeFileSync(join(root, 'skills/check/worker.md'), `工作者约定 ${version}`)
  const [{ name, revision }] = registerMethods(dir, [{ kind: 'directory', root, entry, source: 'examples/check', version }])
  return { name, revision }
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

test('待执行时换包，明确调用只展开原修订，原生回执仍指向原要求', { timeout: 30000 }, async t => {
  const held = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const app = await launch(undefined, {
    preload: new URL('data:text/javascript,process.env.SWITCHBOARD_SLOTS="1"'),
    async beforeReply() { held.resolve(); await release.promise },
  })
  const { dir } = app
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { timeout: 1500 })
  t.after(async () => {
    db.close()
    release.resolve()
    await app.close()
    for (const item of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (item.isDirectory()) chmodSync(join(item.parentPath, item.name), 0o700)
    }
    for (const path of [dir, dir + '-samples']) rmSync(path, { recursive: true, force: true })
  })
  const { agentId } = await prepare(app)
  await app.request('/tasks', { goal: '私信回执核对' })
  await app.request('/tasks/1/runs', { agentId, requestId: 'hold' })
  await held.promise
  const method = register(dir, 'alpha')
  await app.request('/tasks', { goal: '检查工具名单。先不上线。引用 /skill:check' })
  const { id } = await app.request('/tasks/2/runs', { agentId, requestId: 'first' })
  bindRunMethod(db, id, method)
  register(dir, 'beta')
  release.resolve()
  const run = await waitRun(app, id, r => r.status === 'succeeded')
  assert.equal(run.promptDeliveryState, 'received')
  const [, { input }] = calls(dir)
  const block = parseSkillBlock(input)
  assert.equal(block?.name, 'check', input)
  assert.match(block.content, /核对手册 alpha/)
  assert.doesNotMatch(input, /beta/)
  assert.match(block.userMessage!, /先不上线。引用 \/skill:check/)
  assert.equal(db.prepare('SELECT hash FROM run_input_receipts WHERE runId=?').get(id)?.hash, sha(block.userMessage!))
})
