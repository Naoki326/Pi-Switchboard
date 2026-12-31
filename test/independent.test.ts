import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { calls, launch, waitRun } from './fixture.ts'
import type { Task } from '../src/model.ts'

function offered(dir: string) {
  return readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').map(line => {
    const body = JSON.parse(line)
    return (body.tools ?? []).map((t: { function: { name: string } }) => t.function.name)
  })
}

test('不登记项目也能调研、补充和验收，不把服务目录当成文件授权', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const { id: agentId } = await request('/agents', { name: '北辰', role: '方案比较', provider: 'lab', model: 'scout' })
  const { id } = await request('/tasks', { goal: '比较协作框架', context: '内网部署', criteria: '列出取舍' })
  const path = '/tasks/' + id
  const initial = await request(path + '/runs', { agentId, requestId: 'a', cwd: app.project })
  const first = await waitRun(app, initial.id, r => r.status === 'succeeded')
  assert.equal(first.cwd, null)
  assert.match(first.output, /比较协作框架/)
  const next = await request(path + '/runs', { agentId, requestId: 'b', sourceRunId: first.id, question: '补充成本' })
  const last = await waitRun(app, next.id, r => r.status === 'succeeded')
  const followUp = calls(app.dir)[1]
  assert.ok(followUp.messages.some((m: { role: string; content: string }) => m.role === 'assistant' && m.content === first.output))
  assert.match(JSON.stringify(followUp.messages), /内网部署.*列出取舍.*补充成本/s)
  assert.doesNotMatch(followUp.input, /模拟调研|内网部署|列出取舍/)
  for (const names of offered(app.dir)) assert.deepEqual(names.sort(), ['artifact_help', 'ask_human', 'codemode', 'mcp_call', 'mcp_list', 'post_board', 'prepare_artifact', 'read_board'])
  await request(path + '/accept', { runId: last.id })
  const desk = await request('/desk')
  assert.deepEqual(desk.projects, [])
  assert.equal(desk.tasks[0].acceptedRunId, last.id)
  assert.equal(desk.tasks[0].owner, '我')
})

test('独立咨询不读文件，事后关联项目也不扩大原问题的授权', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const agent = (model: string) => request('/agents', { name: model, role: '调研', provider: 'lab', model })
  const lead = await agent('lead'), scout = await agent('scout')
  await request('/tasks', { goal: '调研本地部署' })
  const run = await request('/tasks/1/runs', { agentId: lead.id, requestId: 'ask', collaborate: true, consultantIds: [scout.id] })
  await waitRun(app, run.id, r => r.status === 'succeeded')
  const [task]: Task[] = await request('/tasks')
  const question = task.board.find(e => e.kind === 'question')!
  assert.equal(task.consultations[0].status, 'succeeded')
  assert.deepEqual(offered(app.dir).find(names => names.length === 1), ['codemode'])
  const project = await request('/projects', { path: app.project })
  await request('/tasks/1/project', { projectId: project.id })
  const next = await request(`/board/${question.id}/answer`, { text: '只看内网', resume: true })
  const last = await waitRun(app, next.id, r => r.status === 'succeeded')
  assert.equal(last.cwd, null)
  assert.match(last.output, /只看内网/)
  assert.deepEqual([...new Set(offered(app.dir).flat())].sort(), ['artifact_help', 'ask_human', 'codemode', 'consult', 'mcp_call', 'mcp_list', 'post_board', 'prepare_artifact', 'read_board', 'request_review'])
})
