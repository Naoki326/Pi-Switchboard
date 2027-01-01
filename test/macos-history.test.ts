import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { Run, Task } from '../src/model.ts'
import { launch, prepare, waitRun } from './fixture.ts'
import { assertDeliveryRef } from './delivery-ref.ts'

const target = { skip: process.platform !== 'darwin', timeout: 45000 }

async function projectHistory(t: TestContext, goal = '交付树回环') {
  const root = await mkdtemp(join(tmpdir(), 'history-'))
  const dir = join(root, 'board')
  let app = await launch(dir)
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }) })
  const { project } = app
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, encoding: 'utf8', timeout: 5000 }).trimEnd()
  git('init', '-q', '--template=', '-b', 'main')
  const write = (name: string, data: string | Buffer) => writeFile(join(project, name), data)
  await write('title', 'initial')
  await write('old', 'move')
  await write('obsolete', 'remove')
  await write('asset', Buffer.from([0, 128]))
  git('add', '.')
  git('-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'initial')
  await write('title', 'staged')
  git('add', 'title')
  await write('title', 'dirty')
  const refs = git('show-ref')
  const index = await readFile(join(project, '.git/index'))
  const { agentId, projectId } = await prepare(app)
  await app.request('/tasks', { projectId, goal })
  const run = async (source?: Run, question?: string) => {
    const { id } = await app.request('/tasks/1/runs', { agentId, requestId: crypto.randomUUID(),
      ...source && { sourceRunId: source.id, question, review: { projectId, ownerChangeId: null, revision: source.revision } },
    })
    const job = await waitRun(app, id, r => r.status === 'succeeded')
    const { changes, events } = await app.request(`/runs/${id}/report`)
    assert.equal(events[0].exitCode, 0, events[0].result)
    if (source && question !== '只补说明') {
      assert.equal(job.feedback?.response?.kind, 'revision')
      assert.equal(job.output, events[0].result)
    }
    const [path, files] = events[0].result.trim().split('\n')
    assert.ok(path.startsWith('/'))
    await assert.rejects(stat(path), { code: 'ENOENT' })
    const history = (...args: string[]) => git('--git-dir=' + join(dir, 'development', changes.root), ...args)
    return { job, changes, history, files: JSON.parse(files) }
  }
  async function unchanged(title: string) {
    assert.equal(git('show-ref'), refs)
    assert.equal(git('symbolic-ref', 'HEAD'), 'refs/heads/main')
    assert.deepEqual(await readFile(join(project, '.git/index')), index)
    assert.equal(await readFile(join(project, 'title'), 'utf8'), title)
    assert.deepEqual(await readFile(join(project, 'asset')), Buffer.from([0, 128]))
    assert.equal(git('diff', '--name-only'), 'title')
    assert.equal(git('ls-files', '--others'), title === 'host' ? 'host.txt' : '')
  }
  return { run, unchanged, write, app, agentId, git, async restart() { await app.close(); app = await launch(dir); return app } }
}

test('已有代码差异的交付只补说明：保留版本，不生成空交付提交', target, async t => {
  const { run, unchanged } = await projectHistory(t)
  const { job, history } = await run()
  assert.ok(job.deliveryCommit)
  const before = history('for-each-ref', 'refs/deliveries')
  const explanation = await run(job, '只补说明')
  assert.equal(explanation.job.feedback?.response?.kind, 'report')
  assert.match(explanation.job.output, /补充说明：沿用原代码版本/)
  assert.equal(explanation.job.revision, job.revision)
  assert.equal(explanation.job.deliveryCommit, undefined)
  assert.equal(history('for-each-ref', 'refs/deliveries'), before)
  const followUp = await run(explanation.job, '补注')
  assert.equal(history('rev-parse', followUp.job.deliveryCommit + '^'), job.deliveryCommit)
  await unchanged('dirty')
})

test('清理并重启后，从非最新交付补充：文件、差异及私有提交都指向所选版本', target, async t => {
  const { run, unchanged, write, restart } = await projectHistory(t)
  const { job: first, changes, history } = await run()
  const latest = await run(first, '另版')
  assert.equal(latest.files.title, 'later')
  assert.equal(latest.files['later.txt'], '')
  assert.equal(history('rev-parse', latest.job.deliveryCommit + '^'), first.deliveryCommit)
  await unchanged('dirty')
  await write('title', 'host')
  await write('host.txt', 'host only')
  const app = await restart()
  const report = await app.request(`/runs/${first.id}/report`)
  assert.deepEqual(report.changes, changes)
  const files = ['added', 'asset', 'obsolete', 'old', 'renamed', 'title']
  assert.deepEqual(changes.files, files)
  assert.match(changes.patch, /GIT binary patch/)
  assert.match(changes.patch, /-dirty\n[\s\S]*\+chosen/)
  const more = await run(first, '补注')
  assert.deepEqual(more.files, {
    title: 'chosen', added: 'new', old: null, renamed: 'move', obsolete: null, asset: '00ff41',
    'note.txt': 'note', 'later.txt': null, 'host.txt': null,
  })
  assert.equal(more.job.sourceRunId, first.id)
  assert.equal(more.changes.base, changes.base)
  assert.deepEqual(more.changes.files, [...files, 'note.txt'].sort())
  for (const job of [first, latest.job, more.job]) {
    assertDeliveryRef(history, job)
    t.diagnostic(`${job.id} tree=${job.revision} commit=${job.deliveryCommit}`)
  }
  assert.equal(history('rev-parse', first.deliveryCommit + '^^{tree}'), changes.base)
  assert.equal(history('rev-parse', more.job.deliveryCommit + '^'), first.deliveryCommit)
  assert.equal(history('diff', '--name-status', first.revision!, more.job.revision!), 'A\tnote.txt')
  await app.request('/tasks/1/accept', { runId: more.job.id, revision: more.job.revision })
  await unchanged('host')
})

test('并行调查的实验不回传；负责人原样交回指定开发者快照，只有正式交付提交实际差异', target, async t => {
  const { app, agentId, git, unchanged } = await projectHistory(t, '原样交回开发分工')
  for (const name of ['青禾', '小林']) {
    await app.request('/agents', { name, role: '协作', model: 'scout', provider: 'lab' })
  }
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const { id } = await app.request('/tasks/1/runs', { agentId, transferId: team.teamChanges[0].id, requestId: 'start' })
  await waitRun(app, id, r => r.status === 'succeeded')
  const deadline = Date.now() + 20000
  let task: Task
  do {
    await new Promise(resolve => setTimeout(resolve, 100))
    ;[task] = await app.request('/tasks')
  } while ((!task.runs[0].resumedFrom || task.runs[0].status === 'running') && Date.now() < deadline)
  const owner = task.runs[0]
  assert.equal(owner.resumedFrom, id)
  assert.equal(owner.status, 'succeeded', owner.error ?? '')
  const developer = task.reviews.find(r => r.access === 'develop')!
  const inspector = task.reviews.find(r => r.access === 'inspect')!
  for (const [run, text] of [[developer, 'developer'], [inspector, 'experiment'], [owner, 'developer']] as const) {
    assert.equal(run.status, 'succeeded')
    const { events } = await app.request(`/runs/${run.id}/report`)
    assert.equal(events[0].exitCode, 0, events[0].result)
    assert.equal(events[0].result.trim(), text)
  }
  assert.equal(inspector.revision, null)
  assert.equal(owner.revision, developer.revision)
  assert.ok(owner.deliveryCommit)
  assert.equal(developer.deliveryCommit, undefined)
  assert.equal(inspector.deliveryCommit, undefined)
  const { changes } = await app.request(`/runs/${owner.id}/report`)
  const history = (...args: string[]) => git('--git-dir=' + join(app.dir, 'development', changes.root), ...args)
  assert.equal(history('for-each-ref', '--format=%(refname)', 'refs/deliveries'), 'refs/deliveries/' + owner.id)
  assert.equal(history('show', owner.deliveryCommit + ':result'), 'developer')
  assert.equal(history('diff', '--name-status', owner.deliveryCommit + '^', owner.deliveryCommit), 'A\tresult')
  await unchanged('dirty')
})
