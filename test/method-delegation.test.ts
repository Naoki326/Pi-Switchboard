import assert from 'node:assert/strict'
import { chmodSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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

async function setup(t: TestContext, context?: string) {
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
  await app.request('/tasks', { goal: '逐字引用 /skill:check', context })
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
  const replay = await postRun(app.url, body)
  assert.equal(replay.status, 200)
  assert.equal(replay.headers.get('X-Switchboard-Error-Code'), null)
  assert.equal((await replay.json()).id, id)
  for (const method of [{ name, revision: next }, { name: 'other', revision }, undefined, { name, revision, root: 'bad' }]) {
    const conflict = await postRun(app.url, { ...body, method })
    assert.equal(conflict.status, 409)
    assert.equal(conflict.headers.get('X-Switchboard-Error-Code'), null)
  }
  const [task]: Task[] = await app.request('/tasks')
  assert.deepEqual(task.runs.map(run => run.method), [selected])
  assert.equal(calls(dir).length, 1)
  const fresh = await app.request('/tasks/1/runs', { requestId: 'plain', agentId })
  assert.equal((await waitRun(app, fresh.id, r => r.status === 'succeeded')).method, undefined)
  assert.equal((await postRun(app.url, { requestId: 'plain', agentId, method: { name, revision: next } })).status, 409)
})

test('非法字段和过期修订不留下执行或占用请求号，重新选择后只派发一次', { timeout: 20000 }, async t => {
  const { app, agentId, method } = await setup(t)
  const body = { requestId: 'choose', agentId }
  const [row] = await app.request('/methods')
  for (const input of [null, 'check', [method], {}, row, { ...method, path: 'other' }, { ...method, invoke: true },
    { name: 'check' }, { ...method, name: '../other' }, { ...method, revision: 1 }, { ...method, revision: 'abc' }]) {
    const response = await postRun(app.url, { ...body, method: input })
    assert.equal(response.status, 400, JSON.stringify(input))
    assert.equal(response.headers.get('X-Switchboard-Error-Code'), null)
    assert.match(await response.text(), /方法/)
  }
  publish(app.dir, '2')
  const changed = await postRun(app.url, { ...body, method })
  assert.equal(changed.status, 400)
  assert.match(await changed.text(), /check.*修订已变化/)
  assert.equal(changed.headers.get('X-Switchboard-Error-Code'), 'METHOD_SELECTION_STALE')
  registerMethods(app.dir, [])
  const removed = await postRun(app.url, { ...body, method })
  assert.equal(removed.status, 400)
  assert.match(await removed.text(), /当前没有方法 check/)
  assert.equal(removed.headers.get('X-Switchboard-Error-Code'), 'METHOD_SELECTION_STALE')
  publish(app.dir, '2')
  assert.deepEqual((await app.request('/tasks'))[0].runs, [])
  const [{ name, revision }] = await app.request('/methods')
  const result = await postRun(app.url, { ...body, method: { name, revision } })
  assert.equal(result.status, 201)
  const run = await waitRun(app, (await result.json()).id, r => r.status === 'succeeded')
  assert.deepEqual(run.method, { name, revision, invoke: true })
  assert.equal(calls(app.dir).length, 1)
})

test('绑定写入失败时整笔委派回滚，修复后可用原号重发', { timeout: 20000 }, async t => {
  const { app, agentId, method } = await setup(t)
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const body = { requestId: 'bind', agentId, transferId: team.teamChanges[0].id, method }
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { timeout: 1500 })
  try {
    db.exec(`CREATE TRIGGER fail_binding AFTER INSERT ON run_methods BEGIN SELECT RAISE(ABORT, '绑定写入失败'); END`)
    const failed = await postRun(app.url, body)
    assert.ok(!failed.ok)
    assert.match(await failed.text(), /绑定写入失败/)
    assert.equal(failed.headers.get('X-Switchboard-Error-Code'), null)
    assert.deepEqual((await app.request('/desk')).tasks[0].runs, [])
    db.exec('DROP TRIGGER fail_binding')
  } finally { db.close() }
  const response = await postRun(app.url, body)
  assert.equal(response.status, 201)
  const run = await waitRun(app, (await response.json()).id, r => r.status === 'succeeded')
  assert.deepEqual(run.method, { ...method, invoke: true })
  assert.equal(calls(app.dir).length, 1)
})

test('答复后接续沿用旧修订，重启后仍能区分原始选择和分支', { timeout: 30000 }, async t => {
  const { app, agentId, method, restart } = await setup(t, '待决演练={"question":"核对哪一页？"}')
  const { id } = await app.request('/tasks/1/runs', { requestId: 'ask', agentId, method })
  await waitRun(app, id, r => r.status === 'succeeded')
  const [task]: Task[] = await app.request('/tasks')
  const question = task.board.find(entry => entry.kind === 'question')
  assert.ok(question)
  publish(app.dir, '2')
  const answer = await app.request(`/board/${question.id}/answer`, { text: '第二页', resume: true })
  await waitRun(app, answer.id, r => r.status === 'succeeded')
  const reopened = await restart()
  const [after]: Task[] = (await reopened.request('/desk')).tasks
  assert.deepEqual(after.runs.map(run => [run.id, run.method]), [
    [answer.id, { ...method, invoke: false }], [id, { ...method, invoke: true }],
  ])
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
