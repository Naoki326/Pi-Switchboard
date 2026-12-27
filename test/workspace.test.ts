import assert from 'node:assert/strict'
import test from 'node:test'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './fixture.ts'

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
