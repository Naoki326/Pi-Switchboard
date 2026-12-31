import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import type { Activity, Task } from '../src/model.ts'

async function project(t: test.TestContext, example: string, rule: string) {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const path = join(app.dir + '-samples', '交付手册')
  await mkdir(path)
  await writeFile(join(path, '验收.md'), rule)
  const { projectId, agentId } = await prepare(app, path)
  await request('/tasks', { projectId, goal: '文档演练：' + example, criteria: '验收最新交付\n附全部样本' })
  const task = async (): Promise<Task> => (await request('/tasks'))[0]
  const advance = async (ownerAgentId = agentId) => {
    const team = await request('/tasks/1/team', { revision: (await task()).teamChanges.at(-1)?.id ?? 0, ownerAgentId, participantIds: [] })
    const run = await request('/tasks/1/runs', { agentId: ownerAgentId, transferId: team.teamChanges.at(-1).id, requestId: crypto.randomUUID() })
    return waitRun(app, run.id, r => r.status === 'succeeded', 60000)
  }
  return { ...app, path, task, advance }
}

test('明确决定立即更新现行要求，负责人沿用已有领域依据，不把本次限制和分工写进项目', async t => {
  const rule = '所有项目验收均绑定用户选定的交付。'
  const sample = crypto.randomUUID()
  const { request, task, dir, advance } = await project(t, '沿用', `# 验收\n${rule}\n出处：${sample}`)
  const change = (key: string, text: string) => request('/tasks/1/requirements', { key, decision: 0, text })
  const { decision } = await change('1:1', rule)
  await change('1:2', '仅本次附一个样本')
  await request('/tasks/1/board', { kind: 'note', requestId: 'temp', text: '这轮小林排版' })
  assert.equal((await task()).criteria, rule + '\n仅本次附一个样本')
  const run = await advance()
  assert.match(run.output, new RegExp(`决定 #${decision}.*选定的交付`))
  assert.match(run.output, /适用范围：项目所有验收/)
  assert.match(run.output, /沿用.*验收.md/)
  assert.ok(run.output.includes(sample))
  assert.doesNotMatch(run.output, /小林|一个样本/)
  assert.equal(run.revision, null)
  const [owner] = calls(dir)
  assert.match(owner.input, /仅本次附一个样本/)
  assert.match(JSON.stringify(owner.messages), /未参与讨论的工作/)
})

test('只有文档的项目按同一决定修订词表、领域规则、规格与替代 ADR，提议和临时安排不进入规则', async t => {
  const previous = 'ADR-0001（accepted）：验收随最新版本移动。'
  const unchanged = '复核人不得代替用户验收。'
  const { request, path, dir, advance, task } = await project(t, '修订', previous + '\n' + unchanged + '\n')
  await request('/agents', { name: '林深', role: '咨询', provider: 'lab', model: 'scout' })
  await writeFile(join(path, '0001.md'), previous)
  await writeFile(join(path, '0002.md'), 'proposed：自动通过验收。')
  const column = '交付编号-' + crypto.randomUUID()
  const rule = `所有验收绑定用户选定的交付，报告显示${column}。`
  const { decision } = await request('/tasks/1/requirements', { key: '1:1', decision: 0, text: rule })
  await request('/tasks/1/board', { kind: 'decision', text: '明确替代 ADR-0001，保留原有验收证据。', requestId: 'replace' })
  await request('/tasks/1/board', { kind: 'note', text: '临时讨论：小林整理，建议自动通过验收。', requestId: 'draft' })
  const run = await advance()
  const system = calls(dir)[0].messages.find((m: { role: string }) => m.role === 'system').content
  assert.match(system, /概念.*词表/)
  assert.match(system, /业务规则.*领域文档/)
  assert.match(system, /范围.*验收.*规格/)
  assert.match(system, /真实备选.*反转.*背景.*ADR.*理由.*代价/)
  assert.match(system, /提议.*已接受/)
  assert.match(system, /替代.*新旧关系/)
  const { changes } = await request(`/runs/${run.id}/report`)
  assert.deepEqual(changes.files.sort(), ['0003.md', 'GLOSSARY.md', '规格.md', '验收.md'])
  assert.match(changes.patch, /交付：一次提交供核对的成果/)
  assert.ok(changes.patch.includes('+' + rule))
  assert.ok(changes.patch.includes(`+验收：报告列出${column}`))
  assert.match(changes.patch, /accepted.*替代 ADR-0001/)
  assert.match(changes.patch, /最新版本.*误换.*代价.*保存/)
  assert.doesNotMatch(changes.patch, /临时讨论|自动通过|小林|私信原话/)
  const { consultations, board } = await task()
  assert.equal(consultations[0].status, 'succeeded')
  assert.doesNotMatch(JSON.stringify(board) + run.output, /私信原话/)
  assert.match(run.output, new RegExp(`决定 #${decision}.*${column}`))
  for (const name of changes.files) assert.ok(run.output.includes('修订 ' + name), run.output)
  assert.ok(run.output.includes(`沿用 验收.md：${unchanged}`), run.output)
  assert.equal(await readFile(join(path, '验收.md'), 'utf8'), previous + '\n' + unchanged + '\n')
})

test('无法读取的依据和不符的摘录作为缺口交接，不把提议当成已落实', async t => {
  const { request, task, advance, dir, path } = await project(t, '缺口', 'proposed：选择验收版本。')
  await mkdir(join(path, '依据.md'))
  await writeFile(join(path, '依据.md', '其他.md'), '所有验收固定版本')
  const { decision } = await request('/tasks/1/requirements', { key: '1:1', decision: 0, text: '所有验收固定版本' })
  const first = await advance()
  const { events } = await request(`/runs/${first.id}/report`)
  assert.ok(events.some((e: Activity) => e.tool === 'read' && e.path === '依据.md' && e.failed))
  assert.match(first.output, /待落实.*依据.md/)
  assert.match(first.output, /待落实.*验收.md/)
  assert.doesNotMatch(first.output, /沿用|修订/)
  const handoff = (await task()).board.find(e => e.runId === first.id && e.text.includes('依据.md'))!
  assert.match(handoff.text, /下一步.*负责人/)
  assert.ok(handoff.text.includes(`决定 #${decision}`))
  const next = await request('/agents', { name: '青禾', role: '核对', provider: 'lab', model: 'scout' })
  const second = await advance(next.id)
  assert.notEqual(first.sessionId, second.sessionId)
  assert.ok(calls(dir).at(-1)!.input.includes(JSON.stringify(handoff.text).slice(1, -1)))
  assert.equal(second.revision, null)
})

test('文档委派失败，负责人保留冲突差异、影响与后续安排，未覆盖旧规则', async t => {
  const rule = 'ADR-0001 要求验收最新交付。'
  const app = await project(t, '分工', rule)
  const { task, advance, request } = app
  await request('/agents', { name: '青禾', role: '整理', provider: 'lab', model: 'scout' })
  await request('/tasks/1/requirements', { key: '1:1', decision: 0, text: '固定验收所选交付' })
  const start = await advance()
  assert.ok(start.nextStep)
  const deadline = Date.now() + 60000
  let resumed
  do {
    await delay(100)
    resumed = (await task()).runs.find(r => r.resumedFrom === start.id)
  } while (!resumed && Date.now() < deadline)
  assert.ok(resumed)
  const run = await waitRun(app, resumed.id, r => r.status === 'succeeded', 60000)
  const { reviews, board } = await task()
  assert.equal(reviews[0].status, 'failed')
  assert.match(run.output, /固定验收所选交付/)
  assert.match(run.output, /待落实.*委派失败.*ADR-0001.*最新交付.*误换验收对象/)
  assert.match(run.output, /下一步.*核对替代范围/)
  assert.ok(board.some(e => e.runId === start.id && e.text.includes('核对交回的修订')))
  assert.ok(board.some(e => e.runId === run.id && e.text.includes('核对替代范围')))
  assert.equal(run.revision, null)
})

test('独立调查由负责人交回报告，不创建项目副本或附加文档维护任务', async t => {
  const app = await launch()
  t.after(app.close)
  const { request, dir } = app
  const { id } = await request('/agents', { name: '青禾', role: '调研', provider: 'lab', model: 'scout' })
  await request('/tasks', { goal: '比较本地协作框架' })
  const team = await request('/tasks/1/team', { revision: 0, ownerAgentId: id, participantIds: [] })
  const first = await request('/tasks/1/runs', { requestId: 'start', agentId: id, transferId: team.teamChanges[0].id })
  await waitRun(app, first.id, r => r.status === 'succeeded')
  const [task]: Task[] = await request('/tasks')
  const question = task.board.find(e => e.kind === 'question')!
  const next = await request(`/board/${question.id}/answer`, { text: '完全离线', resume: true })
  const report = await waitRun(app, next.id, r => r.status === 'succeeded')
  assert.match(report.output, /调研.*结论/)
  assert.equal(report.cwd, null)
  assert.deepEqual((await request('/desk')).projects, [])
  assert.equal((await request('/tasks')).length, 1)
  await assert.rejects(stat(join(dir, 'development')), { code: 'ENOENT' })
  for (const call of calls(dir)) assert.doesNotMatch(JSON.stringify(call.messages), /项目文档|项目负责人/)
  assert.doesNotMatch(await readFile(join(dir, 'requests.jsonl'), 'utf8'), /record_documentation/)
})
