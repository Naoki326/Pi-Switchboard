import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import type { Activity, Task } from '../src/model.ts'
import { runLabel } from '../web/work.ts'

const rule = '验收绑定用户选定的交付。'
const path = '验收.md'
async function project(t: test.TestContext) {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const root = join(app.dir + '-samples', '版本核对')
  await mkdir(root)
  await writeFile(join(root, path), '旧规则')
  const { projectId, agentId } = await prepare(app, root)
  const task = async (id: number): Promise<Task> => (await request('/tasks')).find((task: Task) => task.id === id)
  async function deliver(id: number, ownerAgentId = agentId, candidateId?: string) {
    const api = `/tasks/${id}`
    const revision = (await task(id)).teamChanges.at(-1)?.id ?? 0
    const team = await request(api + '/team', { revision, ownerAgentId, participantIds: [] })
    const run = await request(api + '/runs', { agentId: ownerAgentId, transferId: team.teamChanges.at(-1).id, candidateId, requestId: crypto.randomUUID() })
    return waitRun(app, run.id, r => r.status === 'succeeded', 60000)
  }
  return { ...app, root, task, projectId, deliver }
}

test('整体联调和临时副本都通过，但后续修订覆盖了已选子交付的决定；改交原候选后按固定树重核', async t => {
  const { request, task, projectId, deliver, root } = await project(t)
  const goal = '文档演练：整体'
  const { id } = await request('/tasks', { projectId, goal })
  const api = `/tasks/${id}`
  const file = 'docs/rules.md'
  const adopt = (runId: string, decision = 'full') => request(api + '/child-review', {
    requirement: goal, runId, decision, content: file, purpose: '验收规则', evidence: '检查交回文档',
  })
  const combine = () => request(api + '/candidates', { command: 'test -s docs/rules.md' })
  const child = await request(api + '/children', { goal: '文档演练：起草', criteria: '旧规则' })
  await request(`/tasks/${child.id}/requirements`, { key: `${child.id}:1`, decision: 0, text: rule })
  const draft = await deliver(child.id)
  await adopt(draft.id)
  const good = await combine()
  assert.equal(good.verification.code, 0)
  const parallel = await request(api + '/children', { goal: '文档演练：覆盖' })
  const competing = await deliver(parallel.id)
  await adopt(competing.id)
  const conflict = await combine()
  assert.match(conflict.problem, /冲突/)
  assert.ok(conflict.problem.includes(file))
  assert.equal(conflict.tree, undefined)
  await adopt(competing.id, 'replace')

  const startFrom = { taskId: child.id, runId: draft.id, tree: draft.revision }
  const edit = await request(api + '/children', { goal: '文档演练：覆盖', startFrom })
  const overwrite = await deliver(edit.id)
  await adopt(overwrite.id)
  const bad = await combine()
  assert.equal(bad.verification.code, 0)
  assert.match(bad.patch, /\+自动验收/)
  const stage = await deliver(id, undefined, bad.id)
  assert.equal(stage.revision, bad.tree)
  assert.match(stage.overall!.gaps.join('；'), /docs\/rules.md.*摘录不符.*下一步.*负责人/)
  assert.ok(stage.output.includes(`子任务 #${child.id} 已交回 ${draft.revision}`), stage.output)
  assert.ok(stage.output.includes(bad.tree))
  const check = stage.overall!.checks.flatMap(c => c.documents ?? []).find(d => d.excerpt === rule)
  assert.ok(check)
  assert.equal(check.verifiedTree, undefined)
  assert.match(stage.output, /阶段成果/)
  assert.ok((await task(id)).board.some(e => e.runId === stage.id && e.text.includes(file) && e.text.includes('下一步')))
  const fixed = await deliver(id, undefined, good.id)
  assert.equal(fixed.revision, good.tree)
  assert.deepEqual(fixed.overall!.gaps, [])
  assert.ok(fixed.output.includes('最终交付已核实'))
  assert.ok(fixed.output.includes(rule))
  assert.ok(fixed.output.includes(good.tree))
  assert.equal(fixed.overall!.checks.flatMap(c => c.documents ?? []).find(d => d.excerpt === rule)?.verifiedTree, good.tree)
  assert.match((await request(`/runs/${fixed.id}/report`)).changes.patch, /\+验收绑定用户选定的交付/)
  await request(api + '/accept', { runId: fixed.id, revision: fixed.revision })
  assert.equal((await task(id)).acceptedRunId, fixed.id)
  await assert.rejects(readFile(join(root, file)), { code: 'ENOENT' })
})

test('同轮补齐待落实项，最终树核对同决定先后交回的两份文档，黑板保留阶段记录', async t => {
  const { request, task, projectId, deliver } = await project(t)
  const { id } = await request('/tasks', { projectId, goal: '文档演练：同轮补齐', criteria: '旧规则' })
  await request(`/tasks/${id}/requirements`, { key: '1:1', decision: 0, text: rule })
  const run = await deliver(id)
  assert.ok((await task(id)).board.some(e => e.text.includes('词表待补')))
  assert.equal(run.documentGaps, 0)
  assert.match(run.output, /最终交付已核实/)
  assert.doesNotMatch(run.output, /词表待补|阶段成果/)
  assert.ok(run.output.includes(`修订 ${path}：${rule}`))
  assert.match(run.output, /修订 GLOSSARY.md：交付：一次提交供核对的成果/)
  assert.ok(run.output.includes(run.revision!))
})

test('不可读的项目规则即使夹有指定摘录也不能作为自动读取或交付证据；缺失文件另列缺口', async t => {
  const { request, projectId, deliver, root, dir, task } = await project(t)
  const file = 'docs/rules.md'
  await mkdir(join(root, 'docs'))
  await writeFile(join(root, file), Buffer.concat([Buffer.from([0xff]), Buffer.from(rule + '损坏正文')]))
  const { id } = await request('/tasks', { projectId, goal: '文档演练：不可读', criteria: '旧规则' })
  await request(`/tasks/${id}/requirements`, { key: '1:1', decision: 0, text: rule })
  const run = await deliver(id)
  const { events } = await request(`/runs/${run.id}/report`)
  assert.ok(events.some((e: Activity) => e.path === file && e.tool === 'read' && e.failed))
  assert.doesNotMatch(calls(dir)[0].input, /损坏正文/)
  assert.match(run.output, /待落实.*docs\/rules.md.*不可读.*下一步.*负责人/)
  assert.match(run.output, /待落实.*GLOSSARY.md.*文件缺失/)
  assert.doesNotMatch(run.output, /沿用|最终交付已核实/)
  assert.equal(runLabel(await task(id), run), '阶段成果')
})

test('无子任务：整理时正确但交回前被覆盖，在交付和黑板给出决定、实际树、缺口及负责人下一步', async t => {
  const { request, task, projectId, deliver, root, dir } = await project(t)
  const { id } = await request('/tasks', { projectId, goal: '文档演练：交回前覆盖', criteria: '旧规则' })
  const { decision } = await request(`/tasks/${id}/requirements`, { key: '1:1', decision: 0, text: rule })
  const run = await deliver(id)
  const { changes } = await request(`/runs/${run.id}/report`)
  assert.match(changes.patch, /\+自动验收/)
  const { board } = await task(id)
  assert.ok(board.some(e => e.text.includes(`修订 ${path}：${rule}`)))
  assert.match(run.output, /阶段成果.*项目文档/)
  assert.ok(run.output.includes(`决定 #${decision}：${rule}`))
  assert.ok(run.output.includes(run.revision!))
  assert.match(run.output, /待落实.*验收.md.*摘录不符.*下一步.*负责人/)
  assert.doesNotMatch(run.output, /最终交付已核实/)
  assert.ok(board.some(e => e.runId === run.id && e.text.includes(run.revision!) && e.text.includes('下一步')))
  const next = await request('/agents', { name: '青禾', role: '修正', provider: 'lab', model: 'scout' })
  const fixed = await deliver(id, next.id)
  assert.ok(calls(dir).at(-1)!.input.includes('摘录不符'))
  assert.match(fixed.output, /最终交付已核实/)
  assert.ok(fixed.output.includes(`修订 ${path}：${rule}`))
  assert.ok(fixed.output.includes(fixed.revision!))
  assert.ok(fixed.output.includes(`项目起点 ${changes.base} 未包含`))
  assert.ok((await request(`/runs/${fixed.id}/report`)).changes.patch.includes('+' + rule))
  await request(`/tasks/${id}/accept`, { runId: fixed.id, revision: fixed.revision })
  assert.equal((await task(id)).acceptedRunId, fixed.id)
  assert.equal(await readFile(join(root, path), 'utf8'), '旧规则')

  const startFrom = { taskId: id, runId: fixed.id, tree: fixed.revision }
  const later = await request('/tasks', { projectId, goal: '文档演练：沿用', criteria: '旧规则', startFrom })
  await request(`/tasks/${later.id}/requirements`, { key: `${later.id}:1`, decision: 0, text: rule })
  const reused = await deliver(later.id)
  assert.equal(reused.revision, null)
  assert.ok(reused.output.includes(`项目起点 ${fixed.revision} 已包含`), reused.output)
  assert.doesNotMatch(reused.output, /后续工作已使用|项目已采用/)
  assert.match((await request(`/runs/${run.id}/report`)).output, /阶段成果/)
})
