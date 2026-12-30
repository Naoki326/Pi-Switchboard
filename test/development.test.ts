import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { launch, prepare, waitRun } from './fixture.ts'
import { historyFixture, pixel } from './version-fixture.ts'
import type { Activity, Task } from '../src/model.ts'

const target = { skip: process.platform !== 'win32' }

test('负责人默认开发，复核可改可测但不改变送审版本，答复后接续', target, async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId, agentId } = await prepare(app, process.cwd())
  await app.request('/agents', { name: '小林', role: '复核', model: 'scout', provider: 'lab' })
  await app.request('/tasks', { goal: '开发工具回环', projectId })
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const { id } = await app.request('/tasks/1/runs', {
    requestId: 'dev', agentId, transferId: team.teamChanges[0].id,
  })
  const first = await waitRun(app, id, r => r.status === 'succeeded', 90000)
  const report = await app.request('/runs/' + id + '/report')
  const commands = report.events.filter((e: Activity) => e.tool === 'bash')
  assert.deepEqual(commands.map((e: Activity) => e.exitCode), [1, 0, 0], JSON.stringify(commands))
  assert.deepEqual(report.changes.files, ['src/model.ts'])
  assert.match(report.changes.patch, /\+export type DevelopmentSample = number/)
  const [task]: Task[] = await app.request('/tasks')
  assert.equal(task.reviews[0].access, 'inspect')
  assert.equal(task.reviews[0].revision, first.revision)
  assert.match(task.reviews[0].output, /找到新类型/)
  const probe = await app.request('/runs/' + task.reviews[0].id + '/report')
  assert.equal(probe.events.at(-1).exitCode, 0)
  assert.deepEqual(probe.changes.files, ['src/model.ts'])
  const entry = task.board.find(e => e.kind === 'question')!
  const next = await app.request('/board/' + entry.id + '/answer', { text: '请补充', resume: true })
  const second = await waitRun(app, next.id, r => r.status === 'succeeded', 90000)
  assert.equal(second.access, 'develop')
  const more = await app.request('/runs/' + next.id + '/report')
  assert.deepEqual(more.changes.files, ['src/model.ts', 'src/sample.ts'])
  assert.equal(more.events.at(-1).exitCode, 0, more.events.at(-1).result)
})

test('默认委派开发，下一轮复核开发者版本，负责人继续修改和验证', target, async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId, agentId } = await prepare(app, process.cwd())
  for (const name of ['青禾', '小林']) {
    await app.request('/agents', { name, role: '协作', model: 'scout', provider: 'lab' })
  }
  await app.request('/tasks', { goal: '开发工具回环 · 分工', projectId })
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const start = await app.request('/tasks/1/runs', { agentId, transferId: team.teamChanges[0].id, requestId: 'start' })
  await waitRun(app, start.id, r => r.status === 'succeeded', 60000)
  const deadline = Date.now() + 90000
  let task: Task
  do {
    await new Promise(resolve => setTimeout(resolve, 250))
    ;[task] = await app.request('/tasks')
  } while ((task.runs[0].status === 'running' || task.runs[0].nextStep) && Date.now() < deadline)
  const [review, implementation] = task.reviews
  assert.equal(implementation.access, 'develop')
  assert.equal(review.access, 'inspect')
  assert.equal(review.revision, implementation.revision)
  assert.match(review.output, /找到新类型/)
  const final = task.runs[0]
  assert.equal(final.executor, task.owner)
  assert.equal(final.status, 'succeeded', final.error ?? '')
  const report = await app.request('/runs/' + final.id + '/report')
  assert.match(final.deliveryCommit ?? '', /^[a-f0-9]{40}$/)
  assert.equal(review.deliveryCommit, undefined)
  assert.equal(implementation.deliveryCommit, undefined)
  const store = join(app.dir,'development',report.changes.root)
  const committed = execFileSync('git',['--git-dir=' + store,'rev-parse','refs/deliveries/' + final.id + '^{tree}'],{ encoding:'utf8' }).trim()
  assert.equal(committed, final.revision)
  assert.match(report.changes.patch, /DevelopmentSample = string/)
  assert.equal(report.events.at(-1).exitCode, 0)
  await app.request('/tasks/1/accept', { runId: final.id, revision: final.revision })
})

test('历史版本接续：直接委派、分工、复核、答复、补充与再次推进均读取对应文件', target, async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId, projectId, selected, git } = await historyFixture(app)
  const refs = git('show-ref')
  const create = () => app.request('/tasks', { goal: '接续版本回环', projectId, startFrom: selected })
  const direct = await create()
  const team = await create()
  await writeFile(join(app.project, 'src/start.ts'), 'changed on host')
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const { request } = next
  const report = async (id: string) => {
    const { changes, events } = await request('/runs/' + id + '/report')
    assert.equal(events[0].exitCode, 0, events[0].result)
    assert.ok(events[0].result.includes('chosen\n' + pixel.toString('base64')), events[0].result)
    if (changes) assert.equal(changes.base, selected.tree)
    return { changes, read: events[0].result }
  }
  const run = async (id: number, input = {}) => {
    const job = await request(`/tasks/${id}/runs`, { agentId, requestId: crypto.randomUUID(), ...input })
    return waitRun(next, job.id, r => r.status === 'succeeded', 90000)
  }
  const first = await run(direct.id)
  assert.equal(first.revision, null)
  assert.equal((await report(first.id)).changes, undefined)
  await request('/agents', { name: '小林', role: '开发', model: 'scout', provider: 'lab' })
  const path = '/tasks/' + team.id
  const transfer = await request(path + '/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const transferId = transfer.teamChanges[0].id
  const start = await run(team.id, { transferId })
  await report(start.id)
  const deadline = Date.now() + 90000
  let task: Task
  do {
    await new Promise(resolve => setTimeout(resolve, 200))
    ;[task] = await request('/tasks')
  } while (!task.board.some(e => e.kind === 'question') && Date.now() < deadline)
  const question = task.board.find(e => e.kind === 'question')!
  assert.ok(question, JSON.stringify(task))
  const [review, developer] = task.reviews
  assert.deepEqual((await report(developer.id)).changes.files, ['worker.txt'])
  for (const id of [review.id, question.runId!]) {
    const checked = await report(id)
    assert.match(checked.read, /worker.txt/)
    assert.deepEqual(checked.changes.files, ['worker.txt'])
  }
  const answer = await request(`/board/${question.id}/answer`, { text: '继续', resume: true })
  await waitRun(next, answer.id, r => r.status === 'succeeded', 90000)
  assert.deepEqual((await report(answer.id)).changes.files, ['answer.txt', 'worker.txt'])
  const more = await run(team.id, { question: '补一项', sourceRunId: answer.id })
  assert.deepEqual((await report(more.id)).changes.files, ['answer.txt', 'more.txt', 'worker.txt'])
  const advanced = await run(team.id, { transferId })
  const final = await report(advanced.id)
  assert.deepEqual(final.changes.files, ['answer.txt', 'more.txt', 'owner.txt', 'worker.txt'])
  assert.doesNotMatch(final.read, /discard.txt/)
  assert.equal(git('show-ref'), refs)
  assert.equal(await readFile(join(app.project, 'src/start.ts'), 'utf8'), 'changed on host')
})
