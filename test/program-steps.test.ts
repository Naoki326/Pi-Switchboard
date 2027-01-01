import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Task } from '../src/model.ts'
import type { Instance } from '../src/workflows.ts'
import { assertDeliveryRef } from './delivery-ref.ts'
import { calls, launch, prepare, temporaryRoot, waitRun } from './fixture.ts'

const program = {
  id: 'build', kind: 'program', agentId: 1, text: 'echo built > result',
  verify: 'grep -qx built result', timeoutSeconds: 10, retries: 0,
}
const config = { name: '程序制作', goal: '生成并核验文件', enabled: true }
type State = Instance

async function setup(t: TestContext) {
  const root = temporaryRoot('program-steps-')
  const app = await launch(join(root, 'board'))
  t.after(async () => {
    await app.close()
    try { assert.deepEqual(calls(app.dir), []) } finally { rmSync(root, { recursive: true, force: true }) }
  })
  const { projectId } = await prepare(app)
  async function start(steps: object[], input = {}) {
    const flow = await app.request('/workflows', { ...config, steps })
    const { taskId } = await app.request(`/workflows/${flow.id}/start`, {
      requestId: 'start', revision: flow.revision, projectId, input,
    })
    async function state(): Promise<State> {
      return (await app.request('/workflows')).instances.find((i: State) => i.taskId === taskId)
    }
    async function task(): Promise<Task> {
      return (await app.request('/tasks')).find((item: Task) => item.id === taskId)
    }
    async function until(match: (item: State) => boolean) {
      const deadline = Date.now() + 40000
      for (;;) {
        const item = await state()
        if (match(item)) return item
        if (Date.now() >= deadline || ['failed', 'completed', 'stopped'].includes(item.status)) {
          throw Error(JSON.stringify({ item, errors: (await task()).runs.map(r => r.error) }))
        }
        await delay(50)
      }
    }
    return { taskId, state, task, until }
  }
  return { app, start }
}

test('程序写入文件且核验退出为零，未声明交回时仍只是步骤产物', async t => {
  const { app, start } = await setup(t)
  const { taskId, task, until } = await start([program])
  await until(i => i.status === 'completed')
  const [run] = (await task()).runs
  assert.ok(run.revision)
  assert.equal(run.submission, undefined)
  assert.equal(run.deliveryCommit, undefined)
  await assert.rejects(app.request(`/tasks/${taskId}/accept`, { runId: run.id, revision: run.revision }), /交付/)
})

test('程序失败后从上步交付重建，带引号的输入只作数据，核验改动不进入交付', { timeout: 60000 }, async t => {
  const { app, start } = await setup(t)
  const input = { title: `O'Brien "quoted" $(touch injected)\n'; touch injected; #` }
  writeFileSync(join(app.project, 'original'), 'clean')
  const { taskId, task, until } = await start([
    { ...program, submit: '已核对原始输入', id: 'seed', text: `printf '%s' "$SWITCHBOARD_INPUT" > seed.json`,
      verify: 'test -s seed.json && test ! -e injected && echo altered > seed.json', next: 'build' },
    { ...program, submit: '已对照种子和成品', retries: 1, text: `
      set -e
      test "$(cat original)" = clean
      test ! -e injected
      test "$(cat seed.json)" = "$SWITCHBOARD_INPUT"
      if test "$SWITCHBOARD_ATTEMPT" = 1; then
        echo dirty > original
        rm seed.json
        touch failed-only
        exit 17
      fi
      test "$SWITCHBOARD_ATTEMPT" = 2
      test ! -e failed-only
      cp seed.json result
    `, verify: 'cmp seed.json result && echo altered > result && touch verify-only' },
  ], input)
  const done = await until(i => i.status === 'completed')
  const { runs } = await task()
  assert.deepEqual(runs.map(r => r.status), ['succeeded', 'failed', 'succeeded'])
  const [delivery, failed, seed] = runs
  assert.equal(done.previous, delivery.id)
  assert.ok(runs.every(r => r.agentId === program.agentId && r.executor === '本地程序 · 北辰'))
  assert.ok(seed.revision && delivery.revision && seed.revision !== delivery.revision)
  assert.ok(!failed.deliveryCommit)
  const { changes } = await app.request(`/runs/${delivery.id}/report`)
  const history = (...args: string[]) => execFileSync('git', ['--git-dir=' + join(app.dir, 'development', changes.root), ...args],
    { timeout: 5000, encoding: 'utf8' }).trimEnd()
  assertDeliveryRef(history, seed)
  assertDeliveryRef(history, delivery)
  assert.equal(delivery.submission?.kind, 'formal')
  assert.equal(delivery.submission.versions.tree, delivery.revision)
  assert.equal(history('diff', '--name-only', seed.revision, delivery.revision), 'result')
  assert.deepEqual(JSON.parse(history('show', seed.revision + ':seed.json')), input)
  assert.deepEqual(JSON.parse(history('show', delivery.revision + ':result')), input)
  await app.request(`/tasks/${taskId}/accept`, { runId: delivery.id, revision: delivery.revision })
  assert.equal((await task()).acceptedRunId, delivery.id)
  assert.equal(readFileSync(join(app.project, 'original'), 'utf8'), 'clean')
  for (const file of ['seed.json', 'result', 'failed-only', 'verify-only', 'injected']) {
    assert.equal(existsSync(join(app.project, file)), false, file)
  }
})

test('程序明确交回原样文件，无改动时仍固定实际核验的树', async t => {
  const { start } = await setup(t)
  const { task, until } = await start([{ ...program, text: 'test -s README.md', verify: 'test -s README.md', submit: '核对原样程序' }])
  await until(item => item.status === 'completed')
  const [run] = (await task()).runs
  assert.ok(run.inputTree)
  assert.equal(run.submission?.versions.tree, run.inputTree)
  assert.equal(run.deliveryCommit, undefined)
})

test('命令成功但核验失败，不交付也不接续下一步', { timeout: 60000 }, async t => {
  const { app, start } = await setup(t)
  const { taskId, task, until } = await start([{ ...program, verify: 'grep -qx approved result' }, { ...program, id: 'publish' }])
  const failed = await until(i => i.status === 'failed')
  const { runs } = await task()
  assert.equal(failed.cursor, 0)
  assert.equal(failed.previous, null)
  assert.deepEqual(runs.map(r => r.status), ['failed'])
  assert.equal(failed.runId, runs[0].id)
  assert.ok(!runs[0].deliveryCommit)
  await assert.rejects(app.request(`/tasks/${taskId}/accept`, { runId: runs[0].id }))
  assert.equal((await task()).acceptedAt, null)
})

test('退避中终止工作流，越过 retryAt 仍不再创建 Run', { timeout: 60000 }, async t => {
  const { app, start } = await setup(t)
  const { taskId, state, task, until } = await start([{ ...program, retries: 1, text: 'exit 23' }])
  const waiting = await until(i => i.status === 'ready' && !!i.retryAt)
  const due = Date.parse(waiting.retryAt!)
  assert.ok(due > Date.now())
  const [first] = (await task()).runs
  assert.equal(first.status, 'failed')
  await app.request(`/workflows/tasks/${taskId}`, { action: 'stop', revision: waiting.revision })
  await delay(Math.max(0, due - Date.now()) + 1500)
  assert.equal((await state()).status, 'stopped')
  assert.deepEqual((await task()).runs.map(r => r.id), [first.id])
})

test('执行中终止工作流，停止关联 Run，不交付', { timeout: 60000 }, async t => {
  const { app, start } = await setup(t)
  const { taskId, state, task, until } = await start([{ ...program, text: 'sleep 15; echo built > result', timeoutSeconds: 20, retries: 1 }])
  const active = await until(i => i.status === 'running' && !!i.runId)
  if (active.attempt !== undefined) assert.equal(active.attempt, 1)
  await app.request(`/workflows/tasks/${taskId}`, { action: 'stop', revision: active.revision })
  const stopped = await waitRun(app, active.runId!, r => r.status === 'stopped', 10000)
  assert.ok(!stopped.deliveryCommit)
  assert.equal((await state()).status, 'stopped')
  assert.deepEqual((await task()).runs.map(r => r.id), [stopped.id])
})

test('拒绝非法程序步骤和未登记项目，启动失败不留下工作', { timeout: 20000 }, async t => {
  const { app } = await setup(t)
  const define = (overrides: object) => app.request('/workflows', { ...config, steps: [{ ...program, ...overrides }] })
  const flow = await define({ timeoutSeconds: 86400, retries: 5 })
  await define({ timeoutSeconds: 1, retries: 0 })
  for (const invalid of [
    { text: ' ' }, { verify: ' ' }, { verify: undefined }, { agentId: 999 },
    { timeoutSeconds: 0 }, { timeoutSeconds: 86401 }, { timeoutSeconds: 1.5 }, { timeoutSeconds: undefined },
    { retries: -1 }, { retries: 6 }, { retries: 0.5 }, { retries: undefined },
  ]) await assert.rejects(define(invalid), JSON.stringify(invalid))
  for (const projectId of [null, undefined, 999]) {
    await assert.rejects(app.request(`/workflows/${flow.id}/start`, {
      requestId: String(projectId), revision: flow.revision, projectId,
    }), /项目/)
  }
  assert.deepEqual(await app.request('/tasks'), [])
  assert.deepEqual((await app.request('/workflows')).instances, [])
})
