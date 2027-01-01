import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Activity, RunSummary, Task } from '../src/model.ts'
import { launch, prepare, waitRun } from './fixture.ts'
import { assertDeliveryRef } from './delivery-ref.ts'

test('同一工作并行开发复核、构建并点击交付页面，重启后从旧版补充并验收', {
  skip: process.platform !== 'darwin', timeout: 100000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'delivery-'))
  const project = join(root, '工作台')
  let app = await launch(join(root, 'board'))
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }) })
  for (const path of ['web', 'src', 'package.json', 'package-lock.json', '.gitignore', 'test/macos-preview.mjs']) {
    await cp(path, join(project, path), { recursive: true })
  }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, timeout: 5000, encoding: 'utf8' }).trimEnd()
  git('init', '-q', '--template=', '-b', 'main')
  await writeFile(join(project, 'obsolete'), 'old')
  git('add', '.')
  git('-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'initial')
  const refs = git('show-ref')
  const index = await readFile(join(project, '.git/index'))
  const { projectId, agentId } = await prepare(app, project)
  for (const name of ['青禾', '小林']) await app.request('/agents', { name, role: '协作', model: 'scout', provider: 'lab' })
  await app.request('/tasks', { goal: '交付项目工作导航', projectId })
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const transferId = team.teamChanges[0].id
  const start = await app.request('/tasks/1/runs', { agentId, transferId, requestId: 'start' })
  await waitRun(app, start.id, r => r.status === 'succeeded')
  const current = async (): Promise<Task> => (await app.request('/tasks'))[0]
  let task = await current()
  const deadline = Date.now() + 40000
  while ((task.runs[0].nextStep || task.runs[0].status === 'running') && Date.now() < deadline) {
    await delay(100)
    task = await current()
  }
  t.diagnostic(`task=${task.id} start=${start.id}`)
  const first = task.runs[0]
  assert.equal(first.resumedFrom, start.id, first.output)
  assert.equal(first.executor, task.owner)
  const dev = task.reviews.find(r => r.access === 'develop')!
  const review = task.reviews.find(r => r.access === 'inspect')!
  assert.ok(dev.startedAt < review.endedAt! && review.startedAt < dev.endedAt!)
  const report = async (run: RunSummary) => {
    assert.equal(run.status, 'succeeded', run.error ?? '')
    const { changes, events } = await app.request(`/runs/${run.id}/report`)
    const command = events.find((e: Activity) => e.tool === 'bash')
    assert.equal(command?.exitCode, 0, JSON.stringify(events).slice(-2000))
    const path = command.result.match(/^workspace=(\/.*)$/m)?.[1]
    assert.ok(path, command.result)
    await assert.rejects(stat(path), { code: 'ENOENT' })
    t.diagnostic(`${run.executor} ${run.id} ${run.startedAt} → ${run.endedAt} tree=${run.revision} commit=${run.deliveryCommit ?? '-'}`)
    return { changes, output: command.result as string }
  }
  assert.deepEqual((await report(dev)).changes.files, ['obsolete', 'web/app.tsx'])
  assert.match((await report(review)).output, /复核实验/)
  assert.equal(review.revision, null)
  assert.equal(review.deliveryCommit, undefined)
  assert.equal(dev.deliveryCommit, undefined)
  const { changes, output } = await report(first)
  assert.match(output, /dist\/app.js/)
  assert.match(output, /项目工作/)
  assert.match(first.output, /evidence\/preview.png/)
  assert.deepEqual(changes.files, ['evidence/preview.png', 'obsolete', 'web/app.tsx'])
  assert.match(changes.patch, /\+.*项目工作/)
  assert.doesNotMatch(changes.patch, /复核实验/)
  const store = '--git-dir=' + join(app.dir, 'development', changes.root)
  const history = (...args: string[]) => git(store, ...args)
  assert.equal(history('rev-parse', first.deliveryCommit + '^^{tree}'), dev.revision)
  assert.equal(history('diff', '--name-status', changes.base, first.revision!), 'A\tevidence/preview.png\nD\tobsolete\nM\tweb/app.tsx')
  t.diagnostic(`base=${changes.base}\n${output}`)
  assert.equal(history('diff', '--name-status', dev.revision!, first.revision!), 'A\tevidence/preview.png')
  async function supplement(question: string) {
    const { id } = await app.request('/tasks/1/runs', { agentId, requestId: crypto.randomUUID(), question,
      sourceRunId: first.id, review: { projectId, ownerChangeId: transferId, revision: first.revision } })
    const run = await waitRun(app, id, r => r.status === 'succeeded', 30000)
    const result = await report(run)
    assert.equal(run.sourceRunId, first.id)
    assert.equal(run.feedback?.response?.kind, 'revision')
    assert.equal(run.output, result.output)
    assert.equal(history('rev-parse', run.deliveryCommit + '^'), first.deliveryCommit)
    return { run, ...result }
  }
  const later = await supplement('另版')
  assert.match(later.changes.patch, /\+.*另一版导航/)
  await app.close()
  app = await launch(app.dir)
  assert.equal((await current()).runs[0].id, later.run.id)
  assert.deepEqual((await app.request(`/runs/${first.id}/report`)).changes, changes)
  const more = await supplement('补充说明')
  assert.equal(history('-c', 'core.quotepath=false', 'diff', '--name-status', first.revision!, more.run.revision!), 'A\t说明.md')
  assert.deepEqual(more.changes.files, [...changes.files, '说明.md'])
  for (const run of [first, later.run, more.run]) assertDeliveryRef(history, run)
  const png = execFileSync('git', [store, 'show', first.deliveryCommit + ':evidence/preview.png'], { timeout: 5000 })
  for (const run of [first, more.run]) {
    const response = await fetch(`${app.url}/api/runs/${run.id}/image?path=evidence/preview.png`)
    assert.equal(response.status, 200)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png)
  }
  if (process.env.SB82_IMAGE) await writeFile(process.env.SB82_IMAGE, png)
  t.diagnostic(`PNG ${png.length} SHA256 ${createHash('sha256').update(png).digest('hex')}`)
  const accepted = await app.request('/tasks/1/accept', { runId: more.run.id, revision: more.run.revision })
  assert.equal(accepted.acceptedRunId, more.run.id)
  const final = await current()
  assert.equal(final.acceptedRunId, more.run.id)
  assert.equal(final.acceptances.at(-1)?.revision, more.run.revision)
  assert.ok(final.runs.every(run => !run.release && !run.releases?.length))
  t.diagnostic(`accepted=${final.acceptedRunId} revision=${final.acceptances.at(-1)?.revision}`)
  assert.equal(git('show-ref'), refs)
  assert.equal(git('symbolic-ref', 'HEAD'), 'refs/heads/main')
  assert.deepEqual(await readFile(join(project, '.git/index')), index)
  assert.equal(git('status', '--porcelain', '--ignored'), '')
})
