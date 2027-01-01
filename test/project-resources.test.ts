import assert from 'node:assert/strict'
import test from 'node:test'
import { launch, waitRun } from './fixture.ts'
import { gitLab } from './project-git-fixture.ts'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { historyFixture, privateHistory } from './version-fixture.ts'
import { calls } from './fixture.ts'
import { legacyProjects } from './project-resource-fixture.ts'
import { installResources } from '../src/project-resources.ts'
import { openWorkspace } from '../src/development.ts'
import { forkHistory, revisionFor } from '../src/versions.ts'
import { releaseStore } from '../src/releases.ts'

test('旧库中断回滚，重复升级不重放执行，不按同路径补认旧执行', { timeout: 60000 }, async t => {
  const first = await launch()
  const { projectId, taskId, selected, latest } = await historyFixture(first).finally(first.close)
  const file = join(first.dir, 'board.sqlite')
  legacyProjects(file)
  const old = new DatabaseSync(file)
  old.prepare('UPDATE runs SET cwd=? WHERE id=?').run(first.second, latest.runId)
  old.exec('CREATE TABLE project_ids(interrupt)')
  assert.throws(() => installResources(old), /project_ids/)
  assert.equal(old.prepare('SELECT path FROM projects WHERE id=?').get(projectId)?.path, first.project)
  old.exec('DROP TABLE project_ids')
  old.close()
  for (let i = 0; i < 2; i++) {
    const app = await launch(first.dir)
    try {
      const { projects, tasks } = await app.request('/desk')
      assert.equal(projects[0].id, projectId)
      assert.deepEqual(projects[0].resources, [{ id: projectId, revision: 1, path: first.project }])
      assert.equal(tasks[0].id, taskId)
      assert.equal(tasks[0].runs.length, 3)
      assert.equal(tasks[0].acceptances[0].runId, latest.runId)
      assert.deepEqual(calls(first.dir), [])
      await assert.rejects(app.request('/tasks', { projectId, goal: '失去依据', startFrom: latest }))
      if (i === 1) {
        assert.equal((await app.request(`/runs/${selected.runId}/report`)).changes.tree, selected.tree)
        await assert.rejects(app.request('/tasks', { projectId, goal: '无历史根身份', startFrom: selected }))
        assert.deepEqual(calls(app.dir), [])
      }
    } finally { await app.close() }
  }
})

test('移走旧根后按交付的私有 Git 引用检出隔离副本，不能借用同树的其他执行', { timeout: 30000 }, async t => {
  const first = await launch()
  const { taskId, selected, latest } = await historyFixture(first).finally(first.close)
  const file = join(first.dir, 'board.sqlite')
  legacyProjects(file)
  renameSync(first.project, first.project + '-original')
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  installResources(db)
  const snapshot = revisionFor(db, selected.runId, taskId)!
  assert.equal(snapshot.tree, selected.tree)
  await assert.rejects(forkHistory(first.dir, snapshot, latest.runId), /来源代码版本/)
  const fork = await forkHistory(first.dir, snapshot, selected.runId)
  t.after(fork.discard)
  const prior = { root: fork.root, base: selected.tree, tree: selected.tree, files: [], patch: '' }
  const copy = await openWorkspace(first.dir, crypto.randomUUID(), first.project, prior)
  try {
    assert.equal((await copy.readFile('src/start.ts')).toString(), 'chosen\n')
    assert.equal((await copy.snapshot()).tree, selected.tree)
  } finally { await copy.close() }
})

test('旧候选可查看原始差异，但无资源依据不能作为子任务起点', { timeout: 30000 }, async t => {
  const first = await launch()
  const { projectId, taskId, selected, first: base } = await historyFixture(first).finally(first.close)
  const file = join(first.dir, 'board.sqlite')
  legacyProjects(file)
  const db = new DatabaseSync(file)
  const id = crypto.randomUUID()
  const candidate = { id, tree: selected.tree, base: base.tree, files: ['src/start.ts'], inputs: [], items: [], reviewIds: [] }
  db.exec('ALTER TABLE candidates DROP COLUMN resourceId; ALTER TABLE candidates DROP COLUMN resourceRevision')
  db.prepare('INSERT INTO candidates VALUES(?,?,?,?,?,?)').run(id, taskId, projectId, first.project, JSON.stringify(candidate), '旧差异')
  db.close()
  const app = await launch(first.dir)
  t.after(app.close)
  const [task] = await app.request('/tasks')
  assert.equal(task.candidates[0]?.id, id)
  assert.equal(task.candidates[0].historical, true)
  assert.equal((await app.request(`/tasks/${taskId}/candidates/${id}`)).patch, '旧差异')
  await app.request(`/tasks/${taskId}/after-accept`, { action: 'reopen', acceptanceId: task.acceptances[0].id, requestId: 'reopen' })
  await assert.rejects(app.request(`/tasks/${taskId}/children`, { goal: '接续', startCandidateId: id }), /可用候选/)
  assert.deepEqual(calls(app.dir), [])
})

test('有执行时资源绑定时重启仍能检出原始指定树', { timeout: 60000 }, async t => {
  const first = await launch()
  const { projectId, selected, agentId } = await historyFixture(first).finally(first.close)
  const app = await launch(first.dir)
  t.after(app.close)
  await app.request(`/projects/${projectId}/resources`, { path: app.second })
  const child = await app.request('/tasks', { projectId, goal: '继续指定树', startFrom: selected })
  const run = await app.request(`/tasks/${child.id}/runs`, { agentId, requestId: 'start' })
  const result = await waitRun(app, run.id, r => r.status === 'succeeded')
  assert.equal(result.inputTree, selected.tree)
  assert.equal(result.cwd, app.project)
})

test('更早建好的仓库占用原目录，验收后继只读封存树，不获当前根或发布归属', { timeout: 30000 }, async t => {
  const first = await launch()
  writeFileSync(join(first.second, 'private.txt'), '不属于甲')
  const { taskId, agentId, latest } = await historyFixture(first).finally(first.close)
  const file = join(first.dir, 'board.sqlite')
  legacyProjects(file)
  renameSync(first.project, first.project + '-original')
  renameSync(first.second, first.project)
  const app = await launch(first.dir)
  t.after(app.close)
  const [task] = await app.request('/tasks')
  await app.request(`/tasks/${taskId}/after-accept`, { action: 'reopen', acceptanceId: task.acceptances[0].id, requestId: 'reopen' })
  const { id } = await app.request(`/tasks/${taskId}/runs`, { agentId, requestId: 'snapshot' })
  const result = await waitRun(app, id, r => r.status === 'succeeded')
  assert.equal(result.inputTree, latest.tree)
  assert.equal(result.resourceId, null)
  assert.notEqual(result.cwd, first.project)
  assert.equal(result.access, 'inspect')
  const history = privateHistory(first.dir, id)
  assert.equal(history.blob(latest.tree, 'src/start.ts').toString(), 'latest\n')
  assert.doesNotMatch(history.history('ls-tree', latest.tree), /private.txt/)
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  assert.deepEqual(releaseStore(db, first.project).versions(taskId), [])
})

test('升级前目录已被替换，不能用同名新根发布或接续历史交付', { timeout: 30000 }, async t => {
  const first = await launch()
  const { taskId, projectId, selected, agentId } = await historyFixture(first).finally(first.close)
  const file = join(first.dir, 'board.sqlite')
  legacyProjects(file)
  renameSync(first.project, first.project + '-original')
  mkdirSync(first.project)
  const app = await launch(first.dir)
  t.after(app.close)
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  const store = releaseStore(db, app.project)
  assert.deepEqual(store.versions(taskId), [])
  assert.throws(() => store.enqueue(taskId, selected.runId, selected.tree, 'replaced'))
  assert.equal(store.next(), undefined)
  await assert.rejects(app.request('/tasks', { projectId, goal: '不能换根', startFrom: selected }))
  assert.equal((await app.request(`/runs/${selected.runId}/report`)).changes.tree, selected.tree)
  const [task] = await app.request('/tasks')
  await app.request(`/tasks/${taskId}/after-accept`, { action: 'reopen', acceptanceId: task.acceptances[0].id, requestId: 'reopen' })
  await assert.rejects(app.request(`/tasks/${taskId}/runs`, { agentId, requestId: 'wrong-root', resource: { id: projectId, revision: 1 } }), /已验收的代码版本/)
  assert.deepEqual(calls(app.dir), [])
})

test('执行只挂载本次选择的资源，输入树与真实副本相符，同请求不能换资源', { timeout: 60000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const { id } = await request('/projects', { path: app.project })
  const { resources: [a,b] } = await request(`/projects/${id}/resources`, { path: app.second })
  writeFileSync(join(app.project, 'which.txt'), '甲')
  writeFileSync(join(app.second, 'which.txt'), '乙')
  const task = await request('/tasks', { projectId: id, goal: '核实范围' })
  const agent = await request('/agents', { name: '导演', role: '核对', provider: 'lab', model: 'scout' })
  const input = { agentId: agent.id, requestId: 'choice' }
  const url = `/tasks/${task.id}/runs`
  await assert.rejects(request(url, input), /多个资源/)
  await assert.rejects(request(url, { ...input, resource: { id: b.id, revision: 9 } }))
  const run = await request(url, { ...input, resource: { id: b.id, revision: b.revision } })
  const result = await waitRun(app, run.id, r => r.status === 'succeeded')
  assert.equal(result.resourceId, b.id)
  assert.equal(result.resourceRevision, 1)
  assert.equal(result.cwd, app.second)
  assert.equal(privateHistory(app.dir, run.id).blob(result.inputTree!, 'which.txt').toString(), '乙')
  await assert.rejects(request(url, { ...input, resource: { id: a.id, revision: a.revision } }))
})

test('同根项目和移除后重新接入的目录不能接续原树或回退到旧交付', { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const { projectId, taskId, agentId, selected } = await historyFixture(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const store = releaseStore(db, app.project)
  assert.ok(store.versions(taskId).some(r => r.id === selected.runId))
  const other = await request('/projects', { name: '同根', path: app.project })
  const task = `/tasks/${taskId}`
  const [before] = await request('/tasks')
  await request(task + '/after-accept', { action: 'reopen', acceptanceId: before.acceptances[0].id, requestId: 'open' })
  const follow = { requestId: 'wrong', agentId, sourceRunId: selected.runId, question: '继续修改' }
  await request(task + '/project', { fromProjectId: projectId, projectId: other.id })
  assert.deepEqual(store.versions(taskId), [])
  await assert.rejects(request(task + '/runs', follow), /当前项目/)
  await assert.rejects(request('/tasks', { projectId: other.id, goal: '另一项目', startFrom: selected }))
  await request(task + '/project', { fromProjectId: other.id, projectId })
  const route = `/projects/${projectId}/resources`
  await request(route, { id: 1, revision: 1, remove: true })
  await request(route, { path: app.project })
  await assert.rejects(request(task + '/runs', follow), /当前项目/)
  await assert.rejects(request('/tasks', { projectId, goal: '重用路径', startFrom: selected }))
  assert.deepEqual(store.versions(taskId), [])
  assert.equal((await request(`/runs/${selected.runId}/report`)).changes.tree, selected.tree)
  assert.deepEqual(calls(app.dir), [])
})

test('同名新根不能进入旧交付的发布或回退队列', { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { taskId, selected } = await historyFixture(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const store = releaseStore(db, app.project)
  assert.ok(store.versions(taskId).some(r => r.id === selected.runId))
  renameSync(app.project, app.project + '-old')
  mkdirSync(app.project)
  assert.deepEqual(store.versions(taskId), [])
  assert.throws(() => store.enqueue(taskId, selected.runId, selected.tree, 'wrong-root'))
  assert.equal(store.next(), undefined)
})

test('私聊旧指令不能在换仓后推送另一个 origin', { timeout: 30000 }, async t => {
  const f = await gitLab(true)
  t.after(f.close)
  const { request } = f.app
  const path = join(f.dir, '替换仓库')
  f.git(f.dir, 'clone', '-q', f.other, path)
  f.git(path, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'second')
  const old = f.tip(f.other)
  const agent = await request('/agents', { name: '北辰', role: '维护项目', provider: 'lab', model: 'scout' })
  const letter = await request('/mail', { requestId: crypto.randomUUID(), agentId: agent.id,
    question: '内置管理测试，推送登记项目 ' + f.id + ' 的当前分支' })
  await request(`/projects/${f.id}/resources`, { id: 1, revision: 1, path })
  await request(`/mail/${letter.id}/wake`, {})
  await t.waitFor(async () => assert.equal((await request('/mail'))[0].status, 'succeeded'), { timeout: 10000 })
  assert.equal(f.tip(f.other), old)
  assert.ok(!f.calls().includes('push'))
  await f.request('push', { target: '', resource: { id: 1, revision: 2 } })
  assert.equal(f.tip(f.other), f.tip(path))
})

test('同根登记不合并；多目录不猜仓，过期修订和被替换的根不能操作 Git', { timeout: 30000 }, async t => {
  const f = await gitLab()
  t.after(f.close)
  const { request } = f.app
  const other = await request('/projects', { name: '共用代码', path: f.project })
  assert.notEqual(other.id, f.id)
  const route = `/projects/${f.id}/resources`
  const assets = join(f.dir, '素材')
  mkdirSync(assets)
  const { resources: [code, media] } = await request(route, { path: assets })
  await assert.rejects(f.request('push', { target: '' }), /选择/)
  assert.deepEqual(f.calls(), [])
  const resource = { id: code.id, revision: code.revision }
  assert.equal((await f.request('snapshot', { resource })).active.path, f.project)
  await assert.rejects(f.request('snapshot', { resource: other.resources[0] }))
  const moved = join(f.dir, '迁址')
  renameSync(f.project, moved)
  const updated = await request(route, { ...resource, path: moved })
  assert.equal(updated.id, f.id)
  assert.equal(updated.resources[0].revision, 2)
  await assert.rejects(request(route, { ...resource, remove: true }))
  await assert.rejects(f.request('snapshot', { resource }))
  assert.equal((await f.request('snapshot', { resource: { ...resource, revision: 2 } })).active.path, moved)
  const remaining = await request(route, { ...resource, revision: 2, remove: true })
  assert.deepEqual(remaining.resources, [media])
  f.git(f.dir, 'clone', '-q', f.bare, f.project)
  await assert.rejects(request(`/projects/${other.id}/git/snapshot`, {}))
})

test('没有目录的动画项目能讨论，独立调研不归入项目', { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const project = await request('/projects', { name: '动画' })
  assert.deepEqual(project.resources, [])
  assert.equal(project.path, undefined)
  const { id } = await request('/tasks', { goal: '先聊镜头', projectId: project.id })
  await request('/tasks', { goal: '调研' })
  const agent = await request('/agents', { name: '导演', role: '讨论镜头', provider: 'lab', model: 'scout' })
  const run = await request(`/tasks/${id}/runs`, { agentId: agent.id, requestId: 'talk' })
  const result = await waitRun(app, run.id, r => r.status === 'succeeded')
  assert.equal(result.cwd, null)
  assert.equal(result.access, null)
  assert.equal(result.sourceProjectId, project.id)
  const { tasks } = await request('/desk')
  assert.deepEqual(tasks.map((task: { projectId: number | null }) => task.projectId), [null, project.id])
  await assert.rejects(request(`/projects/${project.id}/git/snapshot`, {}))
})
