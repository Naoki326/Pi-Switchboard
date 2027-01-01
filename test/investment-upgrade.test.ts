import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import test, { type TestContext } from 'node:test'
import type { Task } from '../src/model.ts'
import { oldHost } from './continuation-fixture.ts'
import { calls, launch, temporaryRoot, waitRun } from './fixture.ts'

const baseline = '0455691fef35ef3c118fc2ef8c1a17b2d3002b76'

async function workspace(t: TestContext) {
  const old = await oldHost(baseline)
  const dir = temporaryRoot('investment-upgrade-')
  t.after(() => {
    old.cleanup()
    for (const path of [dir, dir + '-samples']) rmSync(path, { recursive: true, force: true, maxRetries: 3 })
  })
  return { old, dir }
}

test('旧版关联提升不增加轮次，仅在正文中提到来源的独立工作仍有自己的轮次', { timeout: 40000 }, async t => {
  const { old, dir } = await workspace(t)
  const legacy = await old.launch(dir)
  const { request } = legacy
  let root: number, promoted: number, other: number
  try {
    for (const name of ['林深', '甲', '乙']) await request('/agents', { name, provider: 'lab', model: 'scout', role: '调研' })
    root = (await request('/tasks', { goal: '动画原片' })).id
    const { id } = await request(`/tasks/${root}/children`, { goal: '分解演练：对比两地样本关联提升演练', criteria: `样本=${crypto.randomUUID()}` })
    const team = await request(`/tasks/${id}/team`, { revision: 0, ownerAgentId: 1, participantIds: [] })
    await request(`/tasks/${id}/runs`, { requestId: 'lead', agentId: 1, transferId: team.teamChanges[0].id, consultantIds: [2, 3] })
    await t.waitFor(async () => {
      const tasks: Task[] = await request('/tasks')
      const filed = tasks.find(t => t.goal === '继续调查样本遗漏')
      assert.ok(filed?.runs.some(r => r.status === 'succeeded'))
      assert.equal(filed.parentTaskId, null)
      assert.ok(tasks.every(t => t.runs.every(r => r.status !== 'running')))
      promoted = filed.id
    }, { timeout: 12000 })
    other = (await request('/tasks', { goal: '研究甲', context: `提升自工作 #${id}` })).id
  } finally { await legacy.close() }

  const release = Promise.withResolvers<void>()
  const occupied = Promise.withResolvers<void>()
  const app = await launch(dir, { preload: new URL("data:text/javascript,process.env.SWITCHBOARD_SLOTS='1'"),
    beforeReply() { occupied.resolve(); return release.promise } })
  const start = (id: number) => app.request(`/tasks/${id}/runs`, { agentId: 2, requestId: 'after-upgrade' })
  const before = calls(dir).length
  try {
    await start((await app.request('/tasks', { goal: '占满工位' })).id)
    await occupied.promise
    const a = await start(root)
    const b = await start(promoted!)
    const c = await start(other)
    release.resolve()
    for (const run of [a, b, c]) await waitRun(app, run.id, r => r.status === 'succeeded')
    assert.deepEqual(calls(dir).slice(before).map(c => c.input.match(/^工作目标：(.+)$/m)?.[1]),
      ['占满工位', '动画原片', '研究甲', '继续调查样本遗漏'])
    const account = async (id: string) => (await app.request(`/usage/run/${id}`)).investment.account
    assert.equal(await account(a.id), `task:${root}`)
    assert.equal(await account(b.id), `task:${root}`)
    assert.equal(await account(c.id), `task:${other}`)
  } finally { release.resolve(); await app.close() }
})
