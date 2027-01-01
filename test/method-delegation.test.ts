import assert from 'node:assert/strict'
import { chmodSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { registerMethods } from '../src/method-catalog.ts'
import type { Task } from '../src/model.ts'
import { calls, launch, prepare, waitRun } from './fixture.ts'

async function postRun(url: string, body: object) {
  return fetch(url + '/api/tasks/1/runs', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
}

function publish(dir: string, version: string) {
  registerMethods(dir, [{ kind: 'single', source: 'example/check', version,
    markdown: `---\nname: check\ndescription: 核对\ndisable-model-invocation: true\n---\n核对第 ${version} 版` }])
}

async function setup(t: TestContext) {
  let app = await launch()
  const dir = app.dir
  t.after(async () => {
    await app.close()
    for (const item of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (item.isDirectory()) chmodSync(join(item.parentPath, item.name), 0o700)
    }
    for (const path of [dir, dir + '-samples']) rmSync(path, { recursive: true, force: true })
  })
  const { agentId } = await prepare(app)
  await app.request('/tasks', { goal: '逐字引用 /skill:check' })
  publish(dir, '1')
  const [{ name, revision }] = await app.request('/methods')
  return { app, agentId, method: { name, revision }, async restart() {
    await app.close()
    app = await launch(dir)
    return app
  } }
}

test('手动委派只选定本次修订，更新目录并重启后仍可核对，原号重发不再派发', { timeout: 30000 }, async t => {
  const { app: first, agentId, method: { name, revision }, restart } = await setup(t)
  const { dir } = first
  const body = { requestId: 'manual', agentId, method: { name, revision } }
  const { id } = await first.request('/tasks/1/runs', body)
  const selected = { name: 'check', revision, invoke: true }
  assert.deepEqual((await waitRun(first, id, r => r.status === 'succeeded')).method, selected)
  publish(dir, '2')
  const app = await restart()
  const [{ revision: next }] = await app.request('/methods')
  assert.notEqual(next, revision)
  assert.equal((await app.request('/tasks/1/runs', body)).id, id)
  for (const method of [{ name, revision: next }, undefined, { name, revision, root: 'bad' }]) {
    assert.equal((await postRun(app.url, { ...body, method })).status, 409)
  }
  const [task]: Task[] = await app.request('/tasks')
  assert.deepEqual(task.runs.map(run => run.method), [selected])
  assert.equal(calls(dir).length, 1)
  const fresh = await app.request('/tasks/1/runs', { requestId: 'plain', agentId })
  assert.equal((await waitRun(app, fresh.id, r => r.status === 'succeeded')).method, undefined)
  assert.equal((await postRun(app.url, { requestId: 'plain', agentId, method: { name, revision: next } })).status, 409)
})

test('补充或追问不能指定方法，也不从正文或所引执行继承选择', { timeout: 20000 }, async t => {
  const { app, agentId, method } = await setup(t)
  const { id } = await app.request('/tasks/1/runs', { requestId: 'first', agentId, method })
  await waitRun(app, id, r => r.status === 'succeeded')
  const follow = { requestId: 'follow', agentId, sourceRunId: id, question: '/skill:check' }
  const rejected = await postRun(app.url, { ...follow, method })
  assert.equal(rejected.status, 400)
  assert.match(await rejected.text(), /方法/)
  const reply = await app.request('/tasks/1/runs', follow)
  assert.equal((await waitRun(app, reply.id, r => r.status === 'succeeded')).method, undefined)
})
