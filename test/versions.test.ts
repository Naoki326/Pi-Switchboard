import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { historicalDeliveries } from './historical-deliveries.ts'
import test from 'node:test'
import { bindRun } from './project-resource-fixture.ts'
import { checkoutRevision, codeDelivery, forkHistory, initialRevision, snapshotRevision } from '../src/versions.ts'
import { calls, launch, waitRun } from './fixture.ts'
import { historyFixture, pixel, white } from './version-fixture.ts'

function storage(dir: string, id: number) {
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(id)!
  const prior = initialRevision(db, task)!
  db.close()
  return { prior, store: join(dir, 'development', prior.root) }
}

function worktree(dir: string, store: string, name: string) {
  const work = join(dir, name)
  mkdirSync(work)
  const copy = async (...args: string[]) => execFileSync('git', ['--git-dir=' + store, '--work-tree=' + work, '-c', 'core.autocrlf=false', ...args], {
    cwd: work, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: join(dir, name + '-index') },
  })
  return { work, copy }
}

test('已验收归档的中间交付：只取指定树，重启后实际检出图片和文本，新历史的差异不含旧改动', async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId, origin, selected, git } = await historyFixture(app)
  const refs = git('show-ref')
  const [original] = await app.request('/tasks')
  const { id } = await app.request('/tasks', { projectId, goal: '独立调整', startFrom: selected })
  writeFileSync(join(app.project, 'src/start.ts'), 'new project source')
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const [task, old] = await next.request('/tasks')
  assert.deepEqual(old, original)
  assert.equal(task.id, id)
  assert.notEqual(task.id, old.id)
  assert.equal(task.projectId, projectId)
  assert.deepEqual(task.startFrom, selected)
  assert.equal(task.startRoot, undefined)
  assert.equal(task.owner, '我')
  assert.equal(task.criteria, '')
  for (const key of ['agentId', 'ownerAgentId', 'acceptedAt', 'acceptedRunId', 'archivedAt']) assert.equal(task[key], null)
  for (const key of ['board', 'teamChanges', 'participantIds', 'consultations', 'runs', 'reviews']) assert.deepEqual(task[key], [])
  assert.equal((await next.request('/desk')).projects.length, 1)
  assert.deepEqual(calls(app.dir), [])
  const { store, prior } = storage(app.dir, id)
  const { base, root, tree } = prior
  assert.notEqual(store, origin)
  assert.equal(tree, selected.tree)
  const { work, copy } = worktree(app.dir, store, 'checkout')
  assert.equal((await copy('show-ref')).trim(), tree + ' refs/snapshots/base')
  assert.deepEqual(prior, { root, base: tree, tree, files: [], patch: '' })
  await assert.rejects(checkoutRevision(copy, { ...prior, base: '0'.repeat(40) }), /不匹配/)
  await checkoutRevision(copy, prior)
  assert.deepEqual(readFileSync(join(work, 'pixel.png')), pixel)
  assert.equal(readFileSync(join(work, 'src/start.ts'), 'utf8'), 'chosen\n')
  const runId = crypto.randomUUID()
  assert.deepEqual(await snapshotRevision(copy, runId, root, base), prior)
  writeFileSync(join(work, 'new.txt'), 'only this task')
  const changed = await snapshotRevision(copy, runId, root, base)
  assert.deepEqual(changed.files, ['new.txt'])
  writeFileSync(join(work, 'pixel.png'), white)
  const version = await snapshotRevision(copy, runId, root, base)
  assert.deepEqual(version.files, ['new.txt', 'pixel.png'])
  assert.match(version.patch, /GIT binary patch/)
  await checkoutRevision(copy, prior)
  assert.deepEqual(readFileSync(join(work, 'pixel.png')), pixel)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  db.prepare(`INSERT INTO runs(id,taskId,requestId,executor,startedAt,status,agentId,cwd,access,revision)
    VALUES(?,?,?,'开发',?,'succeeded',?,?,'develop',?)`)
    .run(runId, id, runId, new Date().toISOString(), old.agentId, realpathSync.native(next.project), version.tree)
  db.prepare('INSERT INTO revisions VALUES(?,?)').run(runId, JSON.stringify(version))
  bindRun(db, runId, projectId)
  historicalDeliveries(db, [runId])
  db.close()
  const derived = await next.request('/tasks', { projectId, goal: '二次接续', startFrom: { taskId: id, runId, tree: version.tree } })
  const second = storage(app.dir, derived.id)
  assert.notEqual(second.store, store)
  assert.equal(second.prior.base, version.tree)
  assert.equal(execFileSync('git', ['--git-dir=' + second.store, 'show', version.tree + ':new.txt'], { encoding: 'utf8' }), 'only this task')
  assert.equal(git('show-ref'), refs)
  assert.equal(git('show', tree + ':src/start.ts'), 'chosen')
  const plain = await next.request('/tasks', { projectId, goal: '默认起点' })
  assert.equal((await next.request('/desk')).tasks.find((v: { id: number }) => v.id === plain.id).startFrom, undefined)
})

test('建档后来源再交付、验收和归档，重启后读取独立保存的原版，不依赖来源对象库', async t => {
  const app = await launch()
  t.after(app.close)
  const { origin, selected, latest } = await historyFixture(app, {
    async beforeLatest(projectId, startFrom) {
      await app.request('/tasks', { projectId, goal: '保留当前交付', startFrom })
      const [, source] = await app.request('/tasks')
      assert.equal(source.runs[0].id, startFrom.runId)
      assert.equal(source.acceptedAt, null)
      assert.equal(source.archivedAt, null)
      assert.equal(source.runs[0].rejectedAt, null)
    },
  })
  await app.close()
  renameSync(origin, origin + '-offline')
  const next = await launch(app.dir)
  t.after(next.close)
  const [created, source] = await next.request('/tasks')
  assert.equal(source.acceptedRunId, latest.runId)
  assert.ok(source.archivedAt)
  assert.deepEqual(created.startFrom, selected)
  const { prior, store } = storage(app.dir, created.id)
  assert.equal(prior.tree, selected.tree)
  const read = (file: string) => execFileSync('git', ['--git-dir=' + store, 'show', 'refs/snapshots/base:' + file])
  assert.deepEqual(read('pixel.png'), pixel)
  assert.equal(read('src/start.ts').toString(), 'chosen\n')
  assert.deepEqual(calls(app.dir), [])
})

test('拒绝路径、伪造快照、跨项目、失配或缺失的树，失败不留下新工作或历史', async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId, selected, first, latest, git, origin } = await historyFixture(app)
  const other = await app.request('/projects', { path: app.second })
  const create = (fields: object) => app.request('/tasks', { goal: '无效请求', projectId, startFrom: selected, ...fields })
  for (const fields of [{ projectId: null }, { projectId: other.id }, { path: app.project }, { startFrom: null },
    { startFrom: { ...selected, taskId: selected.taskId + 1 } }, { startFrom: { ...selected, runId: first.runId } },
    { startFrom: { ...selected, tree: latest.tree } }, { startFrom: { ...selected, tree: undefined } },
    { startFrom: { ...selected, root: first.runId } }, { startFrom: { ...selected, path: app.second } },
    { startFrom: { ...selected, patch: 'forged' } }, { startFrom: { ...selected, runId: '../other' } }]) {
    await assert.rejects(create(fields), /工作|项目|版本/)
  }
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  for (const [field, value] of [['status', 'failed'], ['access', 'inspect'], ['parentRunId', first.runId], ['nextStep', '继续'], ['cwd', app.second]]) {
    const before = db.prepare(`SELECT ${field} FROM runs WHERE id=?`).get(selected.runId)![field]
    const hidden = ['status', 'parentRunId', 'nextStep'].includes(field)
      ? db.prepare('DELETE FROM delivery_submissions WHERE runId=? RETURNING fact').get(selected.runId) : undefined
    db.prepare(`UPDATE runs SET ${field}=? WHERE id=?`).run(value, selected.runId)
    await assert.rejects(create({}), /交付/)
    db.prepare(`UPDATE runs SET ${field}=? WHERE id=?`).run(before, selected.runId)
    if (hidden) db.prepare('INSERT INTO delivery_submissions(runId,fact) VALUES (?,?)').run(selected.runId, hidden.fact)
  }
  const blob = git('rev-parse', selected.tree + ':pixel.png')
  const file = join(origin, 'objects', blob.slice(0, 2), blob.slice(2))
  renameSync(file, file + '-missing')
  await assert.rejects(create({}), /代码版本/)
  renameSync(file + '-missing', file)
  const ref = `refs/snapshots/${selected.runId}/${selected.tree}`
  git('update-ref', ref, latest.tree)
  await assert.rejects(create({}), /代码版本/)
  git('update-ref', '-d', ref)
  await assert.rejects(create({}), /代码版本/)
  db.prepare(`UPDATE revisions SET data=json_set(data,'$.tree',?) WHERE runId=?`).run(latest.tree, selected.runId)
  await assert.rejects(create({}), /不匹配/)
  db.prepare('DELETE FROM revisions WHERE runId=?').run(selected.runId)
  await assert.rejects(create({}), /快照缺失/)
  assert.equal((await app.request('/tasks')).length, 1)
  assert.deepEqual(readdirSync(join(app.dir, 'development')), [first.runId])
  assert.deepEqual(calls(app.dir), [])
})

test('委派不得注入版本、跨工作补充或在起点丢失后退回项目目录', async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId, agentId, selected } = await historyFixture(app)
  const { id } = await app.request('/tasks', { projectId, goal: '读取 src/start.ts', startFrom: selected })
  const run = (fields: object) => app.request(`/tasks/${id}/runs`, { requestId: crypto.randomUUID(), agentId, ...fields })
  await assert.rejects(run({ prior: selected }), /起点/)
  await assert.rejects(run({ cwd: app.second }), /路径/)
  await assert.rejects(run({ question: '越界', sourceRunId: selected.runId }), /本任务/)
  const { store } = storage(app.dir, id)
  renameSync(store, store + '-missing')
  const started = await run({})
  const failed = await waitRun(app, started.id, r => r.status === 'failed')
  assert.match(failed.error!, /历史库缺失/)
  assert.deepEqual(calls(app.dir), [])
})

test('历史起点与冲突补充并存：只认本工作授权的冲突库，后续补充和再次派生不重置版本', async t => {
  const app = await launch(undefined, { preload: new URL('./observe-workspace.ts', import.meta.url) })
  t.after(app.close)
  const { projectId, agentId, selected, latest } = await historyFixture(app)
  const { id: taskId } = await app.request('/tasks', { projectId, goal: '继续开发', startFrom: selected })
  const path = `/tasks/${taskId}`
  const team = await app.request(path + '/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const transferId = team.teamChanges[0].id
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const cwd = realpathSync.native(app.project)
  // 合成交付记录，使用真实且相互独立的树。没有启动发布进程。
  async function deliver(root: string, base: string, name: string) {
    const runId = crypto.randomUUID()
    const { work, copy } = worktree(app.dir, join(app.dir, 'development', root), name)
    await checkoutRevision(copy, { root, base, tree: base, files: [], patch: '' })
    writeFileSync(join(work, 'change.txt'), name)
    const version = await snapshotRevision(copy, runId, root, base)
    db.prepare(`INSERT INTO runs(id,taskId,requestId,executor,startedAt,status,agentId,cwd,access,revision)
      VALUES(?,?,?,'开发',?,'succeeded',?,?,'develop',?)`)
      .run(runId, taskId, runId, new Date().toISOString(), agentId, cwd, version.tree)
    db.prepare('INSERT INTO revisions VALUES(?,?)').run(runId, JSON.stringify(version))
    bindRun(db, runId, projectId)
    historicalDeliveries(db, [runId])
    return { runId, version }
  }
  const original = await deliver(storage(app.dir, taskId).prior.root, selected.tree, 'original')
  const repair = await forkHistory(app.dir, codeDelivery(db, projectId, latest), latest.runId)
  const { runId, version } = await deliver(repair.root, latest.tree, 'repaired')
  const startFrom = { taskId, runId, tree: version.tree }
  const derive = () => app.request('/tasks', { projectId, goal: '从修正版开始', startFrom })
  db.prepare(`INSERT INTO releases(id,requestId,runId,revision,status,message,updatedAt,repairTransferId)
    VALUES(?,?,?,?,'conflict','合成冲突',datetime('now'),?)`)
    .run(repair.root, crypto.randomUUID(), latest.runId, latest.tree, transferId)
  await assert.rejects(derive(), /历史库不匹配/)
  db.prepare('UPDATE releases SET runId=?,revision=?,repairTransferId=NULL WHERE id=?')
    .run(original.runId, original.version.tree, repair.root)
  await assert.rejects(derive(), /历史库不匹配/)
  db.prepare('UPDATE releases SET repairTransferId=?,revision=? WHERE id=?').run(transferId, latest.tree, repair.root)
  await assert.rejects(derive(), /历史库不匹配/)
  db.prepare('UPDATE releases SET revision=? WHERE id=?').run(original.version.tree, repair.root)
  const next = storage(app.dir, (await derive()).id)
  assert.equal(next.prior.base, version.tree)
  assert.notEqual(next.prior.root, repair.root)
  const { work, copy } = worktree(app.dir, next.store, 'derived')
  await checkoutRevision(copy, next.prior)
  assert.equal(readFileSync(join(work, 'change.txt'), 'utf8'), 'repaired')
  assert.deepEqual(readFileSync(join(work, 'pixel.png')), white)
  const request = { agentId, requestId: crypto.randomUUID(), sourceRunId: runId, question: '核对冲突修正',
    review: { projectId, ownerChangeId: transferId, revision: version.tree } }
  const { id } = await app.request(path + '/runs', request)
  const stopped = await waitRun(app, id, run => run.status === 'failed')
  assert.match(stopped.error!, /仅观测工作区入参/)
  assert.deepEqual(JSON.parse(readFileSync(join(app.dir, 'observed.jsonl'), 'utf8')), { id, cwd, prior: version })
  assert.deepEqual(await app.request(path + '/runs', request), { id, status: 'failed' })
  await assert.rejects(app.request(path + '/runs', { ...request, sourceRunId: original.runId }), /已经提交/)
  assert.deepEqual(calls(app.dir), [])
})
