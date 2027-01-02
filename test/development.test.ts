import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, prepare, waitRun } from './fixture.ts'
import { historyFixture, pixel, privateHistory } from './version-fixture.ts'
import type { Activity, Task } from '../src/model.ts'
import { openWorkspace } from '../src/development.ts'

const target = { skip: !['win32', 'linux', 'darwin'].includes(process.platform) }

test('项目命令默认可超过五秒，显式短时限仍生效', { skip: process.platform !== 'darwin' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'command-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const box = await openWorkspace(dir, crypto.randomUUID(), process.cwd())
  t.after(box.close)
  assert.deepEqual(await box.command('sleep 6 && printf ready'), { code: 0, text: 'ready' })
  await assert.rejects(box.command('sleep 6', undefined, 1), /timeout:1/)
})

test('开发在当前源码的独立副本构建，不继承宿主数据；补充从选定版本开始', target, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'development-'))
  const path = 'src/model.ts'
  const original = await readFile(path, 'utf8')
  const first = await openWorkspace(dir, crypto.randomUUID(), process.cwd())
  t.after(() => first.close())
  assert.equal(await first.read(path), original)
  const profile = process.platform === 'win32'
    ? `node -e 'const assert = require("node:assert/strict"); assert.equal(process.env.USERPROFILE, require("node:path").resolve("../home"))'`
    : 'test -z "$USERPROFILE"'
  const output = await first.command('test ! -e .switchboard && test ! -e .git && test ! -e /mnt/c && test ! -e /history && test -z "$SWITCHBOARD_DIR$PI_CODING_AGENT_DIR" && ' + profile + ' && npm run build')
  assert.equal(output.code, 0, output.text)
  assert.match(output.text, /dist\/app.js/)
  await assert.rejects(first.write('../outside', 'no'))
  await first.write(path, original + '\nexport type Example = number\n')
  const v1 = await first.snapshot()
  assert.match(v1.patch, /\+export type Example = number/)
  assert.deepEqual(v1.files, [path])
  const second = await openWorkspace(dir, crypto.randomUUID(), process.cwd(), v1)
  t.after(() => second.close())
  t.after(() => rm(dir, { recursive: true, force: true }))
  assert.match(await second.read(path), /Example = number/)
  await second.write('src/extra.ts', 'export const example = 1\n')
  const v2 = await second.snapshot()
  assert.equal(v2.base, v1.base)
  assert.notEqual(v2.tree, v1.tree)
  assert.deepEqual(v2.files, ['src/extra.ts', path])
  assert.equal((await first.snapshot()).tree, v1.tree)
  assert.equal(await readFile(path, 'utf8'), original)
  const controller = new AbortController()
  const running = first.command('echo started; sleep 30; touch late', controller.signal, undefined, () => controller.abort())
  await assert.rejects(running, /aborted/)
  assert.equal((await first.command('test ! -e late')).code, 0)
})

test('开发保留暂存区和未提交源码，不带入私有文件、正式数据库、服务与环境变量', target, async t => {
  const project = await mkdtemp(join(tmpdir(), 'dev-input-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const dir = join(project, '.switchboard')
  await mkdir(dir)
  await writeFile(join(dir, 'board.sqlite'), 'private')
  await writeFile(join(project, '.env.local'), 'hidden')
  await writeFile(join(project, 'feature.ts'), 'staged')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, encoding: 'utf8' })
  git('init', '-q')
  git('add', 'feature.ts')
  await writeFile(join(project, 'feature.ts'), 'dirty')
  await writeFile(join(project, 'new.ts'), 'untracked')
  const ws = await openWorkspace(dir, crypto.randomUUID(), project)
  t.after(() => ws.close())
  assert.equal(await ws.read('feature.ts'), 'dirty')
  assert.equal(await ws.read('new.ts'), 'untracked')
  const check = await ws.command(`test ! -e .env.local && test ! -e .switchboard && test ! -e /mnt/c && test ! -e /history &&
    node -e "if (Object.keys(process.env).some(k => /TOKEN|SECRET|KEY|PROXY/.test(k))) process.exit(1); require('net').connect(4317,'127.0.0.1').on('connect',()=>process.exit(1)).on('error',()=>process.exit(0))"`)
  assert.equal(check.code, 0, check.text)
  await ws.write('feature.ts', 'changed')
  assert.equal((await ws.command('rm new.ts')).code, 0)
  const revision = await ws.snapshot()
  assert.deepEqual(revision.files, ['feature.ts', 'new.ts'])
  assert.equal(await readFile(join(project, 'feature.ts'), 'utf8'), 'dirty')
  assert.equal(await readFile(join(project, 'new.ts'), 'utf8'), 'untracked')
  assert.equal(await readFile(join(dir, 'board.sqlite'), 'utf8'), 'private')
  assert.equal(git('show', ':feature.ts'), 'staged')
})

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
  assert.deepEqual(more.events.slice(-2).map((e: Activity) => e.tool), ['bash', 'submit_delivery'])
  assert.equal(more.events.at(-2).exitCode, 0, more.events.at(-2).result)
  assert.ok(!more.events.at(-1).failed)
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
  assert.equal(implementation.status, 'succeeded')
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
  const { history } = privateHistory(app.dir, report.changes.root)
  assert.equal(history('for-each-ref', '--format=%(refname) %(objectname)', 'refs/deliveries'),
    `refs/deliveries/${final.id} ${final.deliveryCommit}`)
  assert.equal(history('rev-parse', `${final.deliveryCommit}^{tree}`), final.revision)
  assert.equal(history('rev-parse', `${final.deliveryCommit}^1^{tree}`), implementation.revision)
  assert.match(history('show', `${implementation.revision}:src/model.ts`), /DevelopmentSample = number/)
  assert.deepEqual(report.changes.files, ['src/model.ts'])
  assert.match(report.changes.patch, /DevelopmentSample = string/)
  assert.deepEqual(report.events.slice(-2).map((e: Activity) => e.tool), ['bash', 'submit_delivery'])
  assert.equal(report.events.at(-2).exitCode, 0)
  assert.ok(!report.events.at(-1).failed)
  await app.request('/tasks/1/accept', { runId: final.id, revision: final.revision })
})

test('历史版本接续：直接委派、分工、复核、答复、补充与再次推进均读取对应文件', target, async t => {
  const root = await mkdtemp(join(tmpdir(), 'history-round-'))
  const app = await launch(join(root, 'board'))
  t.after(app.close)
  const { agentId, projectId, selected, git } = await historyFixture(app)
  const refs = git('show-ref')
  const create = () => app.request('/tasks', { goal: '接续版本回环', projectId, startFrom: selected })
  const direct = await create()
  const team = await create()
  await writeFile(join(app.project, 'src/start.ts'), 'changed on host')
  await app.close()
  const next = await launch(app.dir)
  t.after(async () => { await next.close(); await rm(root, { recursive: true, force: true }) })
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
  assert.equal(first.deliveryCommit, undefined)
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
  assert.equal(developer.deliveryCommit, undefined)
  assert.equal(review.deliveryCommit, undefined)
  assert.equal(review.revision, developer.revision)
  const probe = await request('/runs/' + review.id + '/report')
  const experiment = probe.events.find((e: Activity) => e.tool === 'write')
  assert.ok(experiment && !experiment.failed, JSON.stringify(probe.events))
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

test('只读 bash 检查点后工作台中断，重试不重复提交同一版本', target, async t => {
  let checking = false, requests = 0
  const app = await launch(undefined, { beforeReply: async () => {
    // Hold the response after bash returned its result and saved the checkpoint.
    if (checking && ++requests === 2) await new Promise(() => {})
  } })
  t.after(app.close)
  const { projectId, agentId } = await prepare(app)
  await app.request('/tasks', { goal: '历史交付回环', projectId })
  const first = await app.request('/tasks/1/runs', { agentId, requestId: 'first' })
  const chosen = await waitRun(app, first.id, r => r.status === 'succeeded', 90000)
  assert.ok(chosen.deliveryCommit)
  checking = true
  const follow = await app.request('/tasks/1/runs', { agentId, requestId: 'check', question: '只读', sourceRunId: first.id })
  await waitRun(app, follow.id, r => r.status === 'running' && requests === 2, 90000)
  const report = await app.request(`/runs/${follow.id}/report`)
  assert.equal(report.events[0].result.trim(), 'chosen')
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  await waitRun(next, follow.id, r => r.status === 'interrupted' && r.promptDeliveryState === 'received')
  const retry = await next.request(`/runs/${follow.id}/retry`, { requestId: 'retry' })
  const done = await waitRun(next, retry.id, r => r.status === 'succeeded', 90000)
  assert.equal(done.revision, chosen.revision)
  assert.equal(done.deliveryCommit, undefined)
  const { history } = privateHistory(app.dir, report.changes.root)
  assert.equal(history('for-each-ref', '--format=%(objectname)', 'refs/deliveries'), chosen.deliveryCommit)
})

test('工作台重启后补充非最新交付，私有提交沿用所选父版本，无改动不产生空提交', target, async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId, agentId } = await prepare(app)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: app.project, encoding: 'utf8' }).trimEnd()
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'original')
  const version = join(app.project, 'version.txt')
  await writeFile(version, 'staged')
  git('add', 'version.txt')
  await writeFile(version, 'dirty')
  const refs = git('show-ref', '--head')
  const index = git('ls-files', '--stage')
  await app.request('/tasks', { goal: '历史交付回环', projectId })
  async function deliver(service: typeof app, question?: string, sourceRunId?: string) {
    const { id } = await service.request('/tasks/1/runs', { agentId, requestId: crypto.randomUUID(), question, sourceRunId })
    const run = await waitRun(service, id, r => r.status === 'succeeded', 90000)
    const { changes, events } = await service.request(`/runs/${id}/report`)
    assert.equal(events[0].exitCode, 0, events[0].result)
    assert.equal(changes.tree, run.revision)
    return { ...run, changes, read: events[0].result }
  }
  const chosen = await deliver(app)
  const { history } = privateHistory(app.dir, chosen.changes.root)
  const ref = (id: string) => `refs/deliveries/${id}`
  assert.equal(history('rev-parse', ref(chosen.id)), chosen.deliveryCommit)
  assert.equal(history('rev-parse', `${chosen.deliveryCommit}^1^{tree}`), chosen.changes.base)
  assert.equal(history('show', `${chosen.deliveryCommit}^:version.txt`), 'dirty')
  assert.equal(history('show', `${chosen.deliveryCommit}:version.txt`), 'chosen')
  const unchanged = await deliver(app, '只读', chosen.id)
  assert.equal(unchanged.revision, chosen.revision)
  assert.equal(unchanged.deliveryCommit, undefined)
  assert.equal(history('for-each-ref', ref(unchanged.id)), '')
  const latest = await deliver(app, '新版', unchanged.id)
  assert.equal(history('rev-parse', `${latest.deliveryCommit}^`), chosen.deliveryCommit)
  assert.equal(history('show', `${latest.deliveryCommit}:version.txt`), 'latest')
  assert.equal(await readFile(version, 'utf8'), 'dirty')
  await app.close()

  await writeFile(version, 'host')
  await writeFile(join(app.project, 'host.txt'), 'host only')
  const next = await launch(app.dir)
  t.after(next.close)
  const more = await deliver(next, '摘录', chosen.id)
  assert.equal(more.sourceRunId, chosen.id)
  assert.equal(more.read.trim(), 'chosen')
  assert.equal(more.changes.base, chosen.changes.base)
  assert.deepEqual(more.changes.files, ['README.md', 'excerpt.txt', 'version.txt'])
  assert.equal(history('rev-parse', ref(more.id)), more.deliveryCommit)
  assert.equal(history('rev-parse', `${more.deliveryCommit}^`), chosen.deliveryCommit)
  assert.equal(history('rev-parse', `${more.deliveryCommit}^{tree}`), more.revision)
  assert.equal(history('show', `${more.revision}:excerpt.txt`), 'chosen')
  assert.equal(history('ls-tree', '--full-tree', '-r', '--name-only', more.changes.tree), 'excerpt.txt\nsrc/start.ts\nversion.txt')
  assert.equal(git('show-ref', '--head'), refs)
  assert.equal(git('symbolic-ref', 'HEAD'), 'refs/heads/main')
  assert.equal(git('ls-files', '--stage'), index)
  assert.equal(await readFile(version, 'utf8'), 'host')
  assert.equal(git('diff', '--name-only'), 'version.txt')
  assert.equal(git('ls-files', '--others', '--exclude-standard'), 'host.txt')
})
