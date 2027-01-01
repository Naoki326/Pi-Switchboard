import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import { sameProvider } from './work-provider.ts'

type App = Awaited<ReturnType<typeof launch>>
// Pi estimates four characters per token, keeps 20k recent tokens and reserves
// 16k. Two turns cross the threshold, with the second alone filling the tail.
const windowSize = 43000
const recent = '近期意见标记' + 'r'.repeat(82000)
const summaries = (app: App) => calls(app.dir).filter(c => c.messages[0].content.includes('context summarization assistant'))

async function setup(app: App, marker = '') {
  await prepare(app)
  await app.request('/tasks', { goal: '压缩演练' + marker, criteria: '必须离线验证', context: 'a'.repeat(40000) })
  await app.request('/tasks/1/board', { requestId: 'decision', kind: 'decision', text: '原始决定标记' })
}

async function run(app: App, sourceRunId?: string, question?: string, presetId?: string) {
  const { id } = await app.request('/tasks/1/runs', { agentId: 1, requestId: crypto.randomUUID(), sourceRunId, question, presetId })
  return waitRun(app, id, r => r.status !== 'running')
}

test('摘要未写入的要求、指定成果和既往执行可按需核实，分叉看不到后续执行', async t => {
  const launchWorkbench = await sameProvider(t, { contextWindow: windowSize })
  const app = await launchWorkbench()
  await setup(app)
  const a = await run(app)
  const b = await run(app, a.id, recent)
  assert.equal(summaries(app).length, 1)
  const actual = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n')
  const attempts = (await Promise.all([a, b].map(r => app.request(`/usage/run/${r.id}`)))).flatMap(r => r.requests)
  assert.equal(attempts.length, actual.length)
  assert.ok(attempts.every(r => r.sentAt && r.endedAt && r.state === 'finished'))
  await app.close()
  const next = await launchWorkbench()
  const c = await run(next, b.id, '核对工作记录 ' + a.id)
  const results = async (id: string) => (await next.request(`/runs/${id}/report`)).events.map((e: { result: string }) => e.result)
  const [work, board, earlier] = await results(c.id)
  assert.ok(work.includes('必须离线验证') && work.includes('近期进度已核实') && work.includes(b.id))
  assert.ok(board.includes('原始决定标记'))
  assert.ok(earlier.includes('早期交付原文'))
  const fork = await run(next, a.id, '核对工作记录 ' + b.id)
  const [selected, , denied] = await results(fork.id)
  assert.ok(selected.includes('早期交付原文') && !selected.includes('近期进度已核实'))
  assert.doesNotMatch(denied, /近期进度已核实|近期意见标记/)
})

test('未配置压缩时不改变已保存的重试；工作台、成员和预设的显式选择在重启后仍生效', async t => {
  const launchWorkbench = await sameProvider(t, { contextWindow: windowSize })
  const app = await launchWorkbench()
  await setup(app)
  const defaults = await app.request('/capabilities')
  assert.equal(defaults.settings.retry, false)
  assert.equal(defaults.settings.compaction, true)
  writeFileSync(join(app.dir, 'capabilities.json'), JSON.stringify({ settings: {
    thinking: 'auto', defaultModel: null, instructions: '', retry: true,
  } }))
  const inherited = await app.request('/capabilities')
  assert.equal(inherited.settings.retry, true)
  assert.equal(inherited.settings.compaction, true)
  await app.request('/capabilities', { revision: inherited.revision, section: 'settings',
    settings: { ...inherited.settings, compaction: false } })
  const a = await run(app)
  assert.equal(a.status, 'succeeded', a.error ?? undefined)
  await app.close()
  const next = await launchWorkbench()
  assert.equal((await next.request('/capabilities')).settings.retry, true)
  const b = await run(next, a.id, recent)
  assert.equal(b.output, '近期进度已核实')
  assert.equal(summaries(next).length, 0)
  const path = '/agents/1/profile'
  await next.request(path, { ...await next.request(path), base: { compaction: true },
    presets: [{ id: 'off', name: '保留原文', description: '', options: { compaction: false } }] })
  const c = await run(next, b.id, '压缩后继续', 'off')
  assert.equal(c.status, 'succeeded')
  const history = JSON.stringify(calls(next.dir).at(-1)!.messages)
  assert.match(history, /早期交付原文/)
  assert.match(history, /近期意见标记/)
  assert.equal(summaries(next).length, 0)
  const d = await run(next, c.id, '压缩后继续', 'base')
  assert.equal(d.status, 'succeeded')
  assert.equal(summaries(next).length, 1)
})

test('摘要失败保留原文；窗口可用时接续，溢出时明确失败，不循环或交付摘要', async t => {
  const app = await launch(undefined, { contextWindow: windowSize })
  t.after(app.close)
  await setup(app, '模拟摘要失败')
  const a = await run(app)
  const b = await run(app, a.id, recent)
  assert.equal(b.status, 'succeeded', b.error ?? undefined)
  assert.equal(b.output, '近期进度已核实')
  assert.equal(summaries(app).length, 1)
  assert.match(summaries(app)[0].input, /早期交付原文/)
  const attempts = (await app.request(`/usage/run/${b.id}`)).requests
  assert.equal(attempts.filter((r: { status: number }) => r.status === 400).length, 1)
  assert.ok(attempts.every((r: { state: string }) => r.state === 'finished'))
  const c = await run(app, b.id, '压缩后继续')
  assert.equal(c.output, '按新意见交付')
  const continued = calls(app.dir).find(c => c.input.endsWith('压缩后继续'))!
  assert.ok(JSON.stringify(continued.messages).includes('早期交付原文'))
  assert.equal(summaries(app).length, 2)
  const failed = await run(app, c.id, '模拟真实溢出')
  assert.equal(failed.status, 'failed')
  assert.match(failed.error!, /压缩.*摘要服务不可用/)
  assert.match(failed.error!, /context length/)
  assert.equal(summaries(app).length, 3)
  assert.equal(calls(app.dir).filter(c => c.input.endsWith('模拟真实溢出')).length, 1)
  const [task] = await app.request('/tasks')
  assert.deepEqual(task.runs, [failed, c, b, a])
  assert.equal(task.acceptedRunId, null)
  await assert.rejects(app.request('/tasks/1/accept', { runId: failed.id }))
  const { id } = await app.request(`/runs/${failed.id}/retry`, { requestId: 'rebuild' })
  const restored = await waitRun(app, id, r => r.status !== 'running')
  assert.equal(restored.sessionMode, 'rebuild')
  assert.equal(restored.status, 'succeeded')
  assert.match(restored.recovery!, /压缩.*私有/)
  const prompt = calls(app.dir).at(-1)!.input
  assert.match(prompt, /原始决定标记/)
  assert.match(prompt, /按新意见交付/)
  assert.match(prompt, /模拟真实溢出/)
  assert.equal(summaries(app).length, 3)
})

test('未配置时 Pi 自动压缩，重启后携带摘要和近期消息；早期交付仍从原位置分叉', async t => {
  const launchWorkbench = await sameProvider(t, { contextWindow: windowSize })
  const app = await launchWorkbench()
  await setup(app)
  const a = await run(app)
  assert.equal(summaries(app).length, 0)
  const b = await run(app, a.id, recent)
  assert.equal(summaries(app).length, 1)
  assert.ok(summaries(app)[0].input.includes('早期交付原文'))
  assert.equal(b.output, '近期进度已核实')
  await app.close()
  const next = await launchWorkbench()
  const c = await run(next, b.id, '压缩后继续')
  assert.equal(c.sessionId, a.sessionId)
  assert.equal(c.output, '按新意见交付')
  const history = JSON.stringify(calls(next.dir).at(-1)!.messages)
  assert.ok(history.includes('模拟摘要：早期核对完毕') && history.includes('近期意见标记'))
  assert.ok(!history.includes('原始决定标记') && !history.includes('早期交付原文'))
  const fork = await run(next, a.id, '另一个方向')
  assert.equal(fork.sessionMode, 'fork')
  const earlier = JSON.stringify(calls(next.dir).at(-1)!.messages)
  assert.ok(earlier.includes('早期交付原文') && !earlier.includes('近期意见标记') && !earlier.includes('模拟摘要'))
  assert.deepEqual((await next.request('/tasks'))[0].runs.slice(-2), [b, a])
})
