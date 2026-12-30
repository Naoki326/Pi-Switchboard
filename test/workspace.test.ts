import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { launch, serve, waitRun } from './fixture.ts'

test('登记工作目录和协作者，保存委派意向不启动调查', async t => {
  const app = await launch()
  t.after(app.close)
  const models = await app.request('/models')
  assert.ok(models.some((m: {provider:string;model:string}) => m.provider === 'lab' && m.model === 'scout'))
  assert.doesNotMatch(JSON.stringify(models), /lab-test-key/)
  const listing = await app.request('/folders?path=' + encodeURIComponent(app.dir))
  assert.equal(listing.path, app.dir)
  await assert.rejects(app.request('/projects', { path: join(app.dir, 'missing') }))
  const project = await app.request('/projects', { path: app.dir })
  assert.equal((await app.request('/projects', { path: app.dir + '/.' })).id, project.id)
  const config = { name: '青禾', role: '定位重复调用', provider: 'lab', model: 'scout' }
  const agent = await app.request('/agents', config)
  await app.request('/agents/' + agent.id, { ...config, name: '林深' })
  await app.request('/tasks', { goal: '排查重复加载', projectId: project.id, agentId: agent.id,
    priority: '高', context: '冷启动', criteria: '列出调用点' })
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const { projects, agents, tasks: [task] } = await next.request('/desk')
  assert.equal(projects.length, 1)
  assert.equal(agents[0].name, '林深')
  assert.equal(task.context, '冷启动')
  assert.equal(task.criteria, '列出调用点')
  assert.equal(task.priority, '高')
  assert.equal(task.agentId, agent.id)
  assert.equal(task.projectId, project.id)
  assert.deepEqual(task.runs, [])
  assert.equal(statSync(join(app.dir, 'requests.jsonl')).size, 0)
})

test('升级旧任务保留验收和样本，无模型配置时不退回模拟执行', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'switchboard-legacy-'))
  const db = new DatabaseSync(join(dir, 'board.sqlite'))
  db.exec(`
    CREATE TABLE tasks (id INTEGER PRIMARY KEY, goal TEXT, creator TEXT, owner TEXT, createdAt TEXT, archivedAt TEXT, acceptedAt TEXT);
    CREATE TABLE runs (id TEXT PRIMARY KEY, taskId INTEGER, requestId TEXT, executor TEXT, startedAt TEXT,
      endedAt TEXT, sessionId TEXT, file TEXT, status TEXT, output TEXT DEFAULT '', evidence TEXT DEFAULT '',
      error TEXT, question TEXT, UNIQUE(taskId, requestId));
    INSERT INTO tasks VALUES (1,'旧任务','我','我','2026-01-01',NULL,'2026-01-02');
    INSERT INTO runs (id,taskId,requestId,executor,status,output,evidence) VALUES ('first',1,'a','Architect','succeeded','CSV','旧样本');
    PRAGMA user_version=1;`)
  db.close()
  const app = await serve(dir, join(dir,'empty-agent'))
  t.after(app.close)
  const desk = await app.request('/desk')
  assert.equal(desk.lab, false)
  assert.equal(desk.tasks[0].acceptedAt, '2026-01-02')
  const [legacy] = desk.tasks[0].acceptances
  assert.equal(legacy.runId, null)
  assert.equal(legacy.actor, null)
  assert.equal(legacy.acceptedAt, '2026-01-02')
  await app.request('/tasks/1/after-accept', { action: 'reopen', requestId: 'legacy', acceptanceId: legacy.id })
  assert.deepEqual((await app.request('/desk')).tasks[0].acceptances, [legacy])
  await assert.rejects(app.request('/tasks/1/accept', { runId: 'first' }))
  assert.equal(desk.tasks[0].runs[0].agentId, null)
  assert.equal((await app.request('/runs/first/report')).evidence, '旧样本')
  const models = await app.request('/models')
  assert.ok(!models.some((m: { provider: string }) => m.provider === 'lab' || m.provider === 'switchboard'))
  const task = await app.request('/tasks', { goal: '无模型' })
  const agent = await app.request('/agents', { name: '旧配置', role: '调查', model: 'removed', provider: 'lab' })
  const run = await app.request('/tasks/' + task.id + '/runs', { requestId: 'no-model', agentId: agent.id })
  const failed = await waitRun(app, run.id, r => r.status === 'failed')
  assert.match(failed.error!, /模型/)
  assert.equal(failed.sessionId, null)
  assert.equal(failed.output, '')
  await assert.rejects(app.request('/tasks/' + task.id + '/accept', { runId: run.id }))
  await assert.rejects(app.request('/tasks/' + task.id + '/accept', { runId: 'first' }))
})
