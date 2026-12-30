import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { prepareMerge } from '../src/release-merge.ts'
import { simulator } from './provider.ts'
import { serve, prepare, waitRun } from './fixture.ts'

// Exercise the real release worker and the regular development + answer chain.
// Only the provider is simulated. Never give a release job the real cwd.
test('冲突停在原版，授权后负责人拿到三方副本，答复后独立验证，不继承上线授权', async t => {
  const scratch = resolve('.scratch')
  mkdirSync(scratch, { recursive: true })
  const project = mkdtempSync(join(scratch, 'repair-'))
  t.after(() => rmSync(project, { recursive: true }))
  const dir = join(project, '.switchboard')
  for (const name of ['src','web','test','tsconfig.json','package.json','package-lock.json','.gitignore']) {
    cpSync(name, join(project, name), { recursive: true })
  }
  execFileSync('git', ['init', '-q'], { cwd: project })
  const file = join(project, 'conflict.txt')
  writeFileSync(file, 'initial\n')
  const lab = await simulator(join(project, '.scratch', 'provider'))
  const app = await serve(dir, lab.agentDir, false, false, undefined, undefined, project)
  try {
    const { projectId, agentId } = await prepare({ ...app, project, second: lab.second }, project, 'lead')
    const { id } = await app.request('/tasks', { projectId, agentId, goal: '隔离演练：交付与当前项目同段冲突' })
    const path = '/tasks/' + id
    const team = await app.request(path + '/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
    const original = await app.request(path + '/runs', { agentId, requestId: crypto.randomUUID() })
    const run = await waitRun(app, original.id, r => r.status === 'succeeded', 60000)
    assert.ok(run.revision)
    writeFileSync(file, 'current\n')
    const target = { runId: run.id, revision: run.revision, requestId: crypto.randomUUID() }
    await app.request(path + '/release', target)
    await waitRun(app, run.id, r => r.release?.status === 'conflict', 30000)
    assert.equal((await app.request('/tasks'))[0].runs.length, 1)
    const retry = { ...target, requestId: crypto.randomUUID(), repairTransferId: team.teamChanges[0].id }
    const receipt = await app.request(path + '/release', retry)
    assert.deepEqual(await app.request(path + '/release', retry), receipt)
    const failed = await waitRun(app, run.id, r => r.release?.status === 'conflict' && r.release.id === receipt.releaseId, 60000)
    assert.match(failed.release!.message, /已交给北辰/)
    const task = (await app.request('/tasks'))[0]
    assert.equal(task.runs.length, 2)
    const follow = task.runs[0]
    assert.equal(follow.sourceRunId, run.id)
    await waitRun(app, follow.id, r => r.status === 'succeeded', 60000)
    const question = (await app.request('/tasks'))[0].board.find((e: { kind: string }) => e.kind === 'question')
    assert.match(question.text, /同时保留/)
    const answer = await app.request(`/board/${question.id}/answer`, { text: '两项都保留', resume: true })
    const result = await waitRun(app, answer.id, r => r.status === 'succeeded', 180000)
    assert.ok(result.releasable && !result.release)
    const report = await app.request(`/runs/${result.id}/report`)
    assert.match(report.output, /工作台复验.*尚未上线/)
    assert.equal(report.changes.root, receipt.releaseId)
    assert.deepEqual(report.changes.files, ['conflict.txt'])
    assert.match(report.changes.patch, /-current\n\+current \+ delivery/)
    const stage = join(project, '.scratch', 'verify')
    mkdirSync(stage)
    await prepareMerge(project, dir, report.changes, stage)
    assert.equal(readFileSync(join(stage, 'conflict.txt'), 'utf8'), 'current + delivery\n')
    assert.equal(readFileSync(file, 'utf8'), 'current\n')
    assert.equal((await app.request(`/runs/${run.id}/report`)).changes.tree, run.revision)
  } finally { await app.close(); await lab.close() }
})
