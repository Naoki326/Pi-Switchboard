import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { pixel, white } from './version-fixture.ts'
import { correction, reply as mailReply } from './quote-journey.ts'
import { calls, launch, prepare, waitRun } from './fixture.ts'

type App = Awaited<ReturnType<typeof launch>>

async function setup(app: App, sample = '可独立检查') {
  const { projectId } = await prepare(app)
  await app.request('/tasks', { goal: '制作动画', projectId })
  for (const goal of [sample, '隔离发布演练：启用B']) await app.request('/tasks/1/children', { goal })
  await app.request('/tasks/3/team', { ownerAgentId: 1, revision: 0, participantIds: [] })
  const deliver = async (task: number) => {
    const { id } = await app.request(`/tasks/${task}/runs`, { requestId: crypto.randomUUID(), agentId: 1 })
    return waitRun(app, id, r => r.status === 'succeeded')
  }
  const read = async (id: number) => (await app.request('/tasks')).find((task: { id: number }) => task.id === id)
  const arrange = async () => {
    const plan = await app.request('/tasks/1/dependencies', { target: 3, requestId: 'film', agentId: 1,
      step: '正片', action: '按选定样片制作', inputs: [{ source: 2, kind: 'selection' }] })
    return () => app.request('/tasks/3/dependencies', { op: 'choose', planId: plan.id, inputIndex: 0,
      runId: a.id, submissionId: a.submission!.id })
  }
  const a = await deliver(2)
  assert.equal(a.submission?.kind, 'formal')
  assert.equal(a.revision, null)
  assert.ok(a.submission.versions.tree)
  return { a, deliver, read, arrange }
}

test('选定零差异正式交付甲，从甲的源码另开副本，不续目标后来乙的会话', async t => {
  const app = await launch()
  t.after(app.close)
  const path = join(app.project, 'scene.txt')
  writeFileSync(path, '甲')
  const { a, deliver, read, arrange } = await setup(app)
  writeFileSync(path, '乙')
  const b = await deliver(3)
  assert.ok(b.revision)
  const choose = await arrange()
  await choose()
  const plan = (await read(3)).dependencies[0]
  assert.ok(plan.runId, plan.error)
  const film = await waitRun(app, plan.runId, r => r.status === 'succeeded')
  assert.equal(film.sessionFrom, null)
  const input = calls(app.dir).at(-1)!.input
  assert.ok(!input.includes(`从指定交付 ${b.id}`))
  assert.ok(input.includes(`接续版本：${a.submission!.versions.tree}`))
  assert.equal(execFileSync('git', ['--git-dir=' + join(app.dir, 'development', film.id), 'show', `${film.revision}:scene.txt`],
    { encoding: 'utf8', timeout: 5000 }), '甲')
  assert.equal((await read(2)).acceptedAt, null)
  assert.equal(a.deliveryCommit, undefined)
  assert.equal(film.inputTree, a.submission!.versions.tree)
  await assert.rejects(app.request('/tasks/2/accept', { runId: a.id, revision: a.submission!.versions.tree }))
})

test('同一路径移除再登记为新资源，不能把甲的核验树带到新资源', async t => {
  const app = await launch()
  t.after(app.close)
  const { arrange, read } = await setup(app)
  await app.request('/projects/1/resources', { id: 1, revision: 1, remove: true })
  await app.request('/projects/1/resources', { path: app.project })
  const choose = await arrange()
  await assert.rejects(choose(), /资源|项目/)
  const film = await read(3)
  assert.equal(film.dependencies[0].inputs[0].selection, undefined)
  assert.equal(film.runs.length, 0)
})

for (const changed of [true, false]) test(`从 C 建档后改选${changed ? '代码 A' : '零差异树'}，重启后能打开 B 报告并从 B 继续`, async t => {
  let app = await launch()
  t.after(() => app.close())
  const { projectId, agentId } = await prepare(app)
  const run = async (taskId: number, input = {}) => {
    const { id } = await app.request(`/tasks/${taskId}/runs`, { agentId, requestId: crypto.randomUUID(), ...input })
    return waitRun(app, id, r => r.status === 'succeeded')
  }
  await app.request('/tasks', { projectId, goal: '隔离发布演练：启用C' })
  const original = await run(1)
  assert.ok(original.revision)
  await app.request('/tasks/1/children', { goal: changed ? '隔离发布演练：启用A' : '可独立检查' })
  const selected = await run(2)
  assert.equal(!!selected.revision, changed)
  const tree = selected.submission?.versions.tree
  assert.ok(tree)
  assert.notEqual(tree, original.revision)
  const startFrom = { taskId: 1, runId: original.id, tree: original.revision }
  await app.request('/tasks/1/children', { goal: '隔离发布演练：启用B', startFrom })
  const plan = await app.request('/tasks/1/dependencies', { target: 3, requestId: 'switch', agentId,
    step: '组合', action: '在选定版本上实现 B', inputs: [{ source: 2, kind: 'selection' }] })
  await app.request('/tasks/3/dependencies', { op: 'choose', planId: plan.id, inputIndex: 0,
    runId: selected.id, submissionId: selected.submission!.id })
  const task = (await app.request('/tasks')).find((item: { id: number }) => item.id === 3)
  assert.deepEqual(task.startFrom, startFrom)
  const b = await waitRun(app, task.dependencies[0].runId, r => r.status === 'succeeded')
  assert.equal(b.inputTree, tree)
  assert.equal(b.submission?.kind, 'formal')
  assert.ok(b.revision)
  await app.close()
  app = await launch(app.dir)
  const { changes } = await app.request(`/runs/${b.id}/report`)
  assert.equal(changes.base, tree)
  assert.deepEqual(changes.files, ['src/featureB.ts'])
  const files = execFileSync('git', ['--git-dir=' + join(app.dir, 'development', changes.root), 'ls-tree', '-r', '--name-only', b.revision],
    { encoding: 'utf8', timeout: 5000 }).split('\n')
  assert.equal(files.includes('src/featureA.ts'), changed)
  assert.ok(files.includes('src/featureB.ts'))
  assert.ok(!files.includes('src/featureC.ts'))
  const continued = await run(3, { sourceRunId: b.id, question: '继续核对组合' })
  assert.equal(continued.inputTree, b.revision)
  assert.equal((await app.request(`/runs/${continued.id}/report`)).changes.base, tree)
  await app.request('/projects/1/resources', { id: 1, revision: 1, remove: true })
  await app.request('/projects/1/resources', { path: app.project })
  assert.deepEqual((await app.request(`/runs/${b.id}/report`)).changes, changes)
  await assert.rejects(run(3, { sourceRunId: b.id, question: '换仓后不能重用' }), /资源|项目/)
  assert.equal(calls(app.dir).length, 4)
})

async function picture(t: TestContext, beforeReply?: () => Promise<void>) {
  const digest = createHash('sha256').update(pixel).digest('hex')
  const asset = { id: 'frame', caption: '开场', digest, byteLength: pixel.length, mediaType: 'image/png', relation: 'work' }
  const draft = { formatVersion: 1, title: '样片', assets: [asset], sections: [{ id: 'scene', title: '开场', blocks: [
    { id: 'first', kind: 'media', assetId: asset.id, name: 'frame.png' },
  ] }] }
  const app = await launch(undefined, { rehearsal: () => ({ draft, paths: { frame: 'frame.png' } }),
    preload: new URL('data:text/javascript,process.env.SWITCHBOARD_SLOTS="1"'), beforeReply })
  t.after(app.close)
  writeFileSync(join(app.project, 'frame.png'), pixel)
  const sample = await setup(app, '独立阅读演练')
  const file = join(app.dir, 'artifacts', '2', digest)
  assert.deepEqual(readFileSync(file), pixel)
  return { app, file, ...sample }
}

test('封存原图丢失或被等长图片替换时不能选样，补回甲后可以选样开工', async t => {
  const { app, file, arrange, read } = await picture(t)
  const choose = await arrange()
  renameSync(file, file + '.original')
  await assert.rejects(choose(), /缺失|损坏/)
  writeFileSync(file, white)
  await assert.rejects(choose(), /缺失|损坏/)
  const film = await read(3)
  assert.equal(film.dependencies[0].inputs[0].selection, undefined)
  assert.equal(film.runs.length, 0)
  renameSync(file + '.original', file)
  await choose()
  const plan = (await read(3)).dependencies[0]
  await waitRun(app, plan.runId, r => r.status === 'succeeded')
})

test('验收后的原图丢失，继续不能改写原判断；恢复后从甲继续，重投不重开', async t => {
  const { app, file, a, read } = await picture(t)
  await app.request('/tasks/2/team', { ownerAgentId: 1, revision: 0, participantIds: [] })
  await app.request('/tasks/2/accept', { runId: a.id, revision: null })
  const state = await read(2)
  const params = { requestId: 'continue', text: '继续核对首帧', projectId: state.projectId, transferId: state.teamChanges[0].id }
  const resume = () => app.request('/tasks/2/continue', { ...params, runId: a.id,
    workRevision: state.workRevision, versions: a.submission!.taskRevision })
  renameSync(file, file + '.original')
  await assert.rejects(resume(), /缺失|损坏/)
  await assert.rejects(app.request('/tasks/2/after-accept', { ...params, action: 'continue', acceptanceId: state.acceptances[0].id }), /缺失|损坏/)
  const unchanged = await read(2)
  assert.equal(unchanged.acceptedRunId, a.id)
  assert.equal(unchanged.runs.length, 1)
  assert.equal(unchanged.workRevision, state.workRevision)
  renameSync(file + '.original', file)
  const receipt = await resume()
  const result = await waitRun(app, receipt.id, r => r.status === 'succeeded')
  assert.equal(result.inputTree, a.submission!.versions.tree)
  renameSync(file, file + '.original')
  assert.deepEqual(await resume(), receipt)
  assert.equal((await read(2)).runs.length, 2)
})

for (const accepted of [true, false]) test(`原话题要求复算${accepted ? '已验收' : '未结'}样片，缺图或等长替换不产生意见，原图恢复后只接续一次`, async t => {
  const { app, file, a, read } = await picture(t)
  await app.request('/tasks/2/team', { ownerAgentId: 1, revision: 0, participantIds: [] })
  if (accepted) await app.request('/tasks/2/accept', { runId: a.id, revision: null })
  const original = await read(2)
  const context = { references: [{ kind: 'evidence', part: 'output', taskId: 2, runId: a.id, start: 0, excerpt: a.output.slice(0, 14) }] }
  const send = (requestId: string) => app.request('/mail', { agentId: 1, requestId, question: '复算差额并交回', context })
  renameSync(file, file + '.original')
  for (const fault of ['missing', 'replaced']) {
    if (fault === 'replaced') writeFileSync(file, white)
    const before = calls(app.dir).length
    const mail = await mailReply(app, (await send(fault)).id)
    assert.match(mail.answer!, /缺失|损坏/)
    assert.ok(!mail.dispositions?.length)
    const current = await read(2)
    assert.equal(current.closedAt, original.closedAt)
    assert.equal(current.acceptedRunId, original.acceptedRunId)
    assert.equal(current.workRevision, original.workRevision)
    assert.deepEqual(current.board, original.board)
    assert.deepEqual(current.runs, original.runs)
    assert.equal(calls(app.dir).length, before + 1, '仅回复原信')
  }
  renameSync(file + '.original', file)
  const mail = await mailReply(app, (await send('restored')).id)
  const receipt = mail.dispositions?.[0]
  assert.ok(receipt?.runId, mail.answer!)
  assert.equal(receipt.sourceRunId, a.id)
  const run = await waitRun(app, receipt.runId, r => r.status === 'succeeded')
  assert.equal(run.sourceRunId, a.id)
  assert.ok(run.feedback)
  assert.equal(run.inputTree, a.submission!.versions.tree)
  if (accepted) assert.equal((await read(2)).startingRunId, a.id)
  renameSync(file, file + '.original')
  assert.deepEqual((await send('restored')).dispositions, mail.dispositions)
  assert.equal((await read(2)).runs.length, 2)
})

test('同一原信中缺图挡住复算，不影响独立的退出费用调查', async t => {
  const { app, file, a, read } = await picture(t)
  await app.request('/tasks/2/team', { ownerAgentId: 1, revision: 0, participantIds: [] })
  await app.request('/tasks/2/accept', { runId: a.id, revision: null })
  const prices = '2026-12-01，华东区，人民币含税。青山渲染月付 621 元，或包年 6,120 元，中途退出不退款。云桥按月 591 元，退出另收一次性 120 元。均无超量用量。'
  const first = await mailReply(app, (await app.request('/mail', { agentId: 1, requestId: 'prices', question: '这两家有什么区别？',
    context: { references: [{ kind: 'clip', excerpt: prices }] } })).id)
  renameSync(file, file + '.original')
  const mail = await mailReply(app, (await app.request('/mail', { agentId: 1, requestId: 'both', question: correction, replyTo: first.id,
    context: { references: [{ kind: 'evidence', part: 'output', taskId: 2, runId: a.id, start: 0, excerpt: a.output.slice(0, 14) }] } })).id)
  assert.match(mail.answer!, /缺失|损坏/)
  assert.deepEqual(mail.dispositions?.map(d => d.kind), ['create'])
  const other = await waitRun(app, mail.dispositions![0].runId!, r => r.status === 'succeeded')
  assert.match(other.output, /3546 \+ 120 = 3666/)
  assert.equal((await read(2)).acceptedRunId, a.id)
  assert.equal((await read(2)).runs.length, 1)
})

for (const mode of ['选样', '继续', '原话题已验收', '原话题未结']) test(`${mode}后排队期间原件丢失，取得工位时不能把缺件交给成员`, async t => {
  let occupied = false
  const slot = Promise.withResolvers<void>()
  const { app, a, file, arrange, read } = await picture(t, async () => {
    if (!occupied) return
    occupied = false
    await slot.promise
  })
  const { id } = await app.request('/tasks', { goal: '可独立检查字幕' })
  occupied = true
  const busy = await app.request(`/tasks/${id}/runs`, { requestId: 'busy', agentId: 1 })
  let runId: string
  try {
    await waitRun(app, busy.id, () => calls(app.dir).length === 2)
    if (mode === '选样') {
      const choose = await arrange()
      await choose()
      runId = (await read(3)).dependencies[0].runId
    } else if (mode.startsWith('原话题')) {
      await app.request('/tasks/2/team', { ownerAgentId: 1, revision: 0, participantIds: [] })
      if (mode === '原话题已验收') await app.request('/tasks/2/accept', { runId: a.id, revision: null })
      const sent = await app.request('/mail', { agentId: 1, requestId: 'queued', question: '复算差额并交回',
        context: { references: [{ kind: 'evidence', part: 'output', taskId: 2, runId: a.id, start: 0, excerpt: a.output.slice(0, 14) }] } })
      const mail = await mailReply(app, sent.id)
      runId = mail.dispositions![0].runId!
    } else {
      await app.request('/tasks/2/team', { ownerAgentId: 1, revision: 0, participantIds: [] })
      await app.request('/tasks/2/accept', { runId: a.id, revision: null })
      const state = await read(2)
      const receipt = await app.request('/tasks/2/continue', { requestId: 'continue', text: '继续核对首帧',
        projectId: state.projectId, transferId: state.teamChanges[0].id, runId: a.id,
        workRevision: state.workRevision, versions: a.submission!.taskRevision })
      runId = receipt.id
    }
    await waitRun(app, runId, r => !!r.slot?.queued)
    renameSync(file, file + '.original')
  } finally { slot.resolve() }
  await waitRun(app, busy.id, r => r.status === 'succeeded')
  const result = await waitRun(app, runId, r => r.status !== 'running')
  assert.equal(result.status, 'failed')
  assert.match(result.error!, /缺失|损坏/)
  const requests = mode.startsWith('原话题') ? 3 : 2
  assert.equal(calls(app.dir).length, requests)
  renameSync(file + '.original', file)
  const retry = await app.request(`/runs/${runId}/retry`, { requestId: 'restored' })
  const restored = await waitRun(app, retry.id, r => r.status === 'succeeded')
  assert.equal(restored.inputTree, a.submission!.versions.tree)
  assert.equal(calls(app.dir).length, requests + 1)
})
