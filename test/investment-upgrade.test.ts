import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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
    promoted = await t.waitFor(async () => {
      const tasks: Task[] = await request('/tasks')
      const filed = tasks.find(t => t.goal === '继续调查样本遗漏')
      assert.ok(filed && filed.runs.some(r => r.status === 'succeeded'))
      assert.equal(filed.parentTaskId, null)
      assert.ok(tasks.every(t => t.runs.every(r => r.status !== 'running')))
      return filed.id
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
    const b = await start(promoted)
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

test('旧版已提交的答复只执行一次，排队私信沿用原话题，失联执行不重发', { timeout: 40000 }, async t => {
  const { old, dir } = await workspace(t)
  writeFileSync(join(dir, 'crash-at'), JSON.stringify({ when: 'after', condition: "SELECT 1 FROM continuations WHERE state='ready' AND kind='answer'" }))
  const release = Promise.withResolvers<void>()
  const legacy = await old.launch(dir, { preload: new URL('./continuation-crash.mjs', import.meta.url), async beforeReply() {
    if (calls(dir).at(-1)?.input.includes('待对账的制作')) await release.promise
  } })
  const { request } = legacy
  const text = '只采用样片甲的音轨'
  let taskId: number, topic: number, follow: number, lost: string, consultation: number
  try {
    await request('/agents', { name: '导演', role: '制作', provider: 'lab', model: 'lead' })
    await request('/agents', { name: '剪辑', role: '剪辑', provider: 'lab', model: 'scout' })
    taskId = (await request('/tasks', { goal: '核对制作范围', priority: '高' })).id
    const ask = await request(`/tasks/${taskId}/runs`, { requestId: 'ask', agentId: 1, collaborate: true, consultantIds: [2] })
    await waitRun(legacy, ask.id, r => r.status === 'succeeded')
    const [task]: Task[] = await request('/tasks')
    const question = task.board.find(e => e.kind === 'question')!
    const [mail] = await request('/mail')
    assert.equal(mail.runId, ask.id)
    consultation = mail.id
    topic = (await request('/mail', { agentId: 2, question: '样片能否试听', requestId: 'topic' })).id
    await request(`/mail/${topic}/wake`, {})
    await t.waitFor(async () => assert.equal((await request('/mail'))[0].status, 'succeeded'))
    follow = (await request('/mail', { agentId: 2, replyTo: topic, question: '还有几个版本', requestId: 'follow' })).id
    const other = await request('/tasks', { goal: '待对账的制作' })
    lost = (await request(`/tasks/${other.id}/runs`, { requestId: 'lost', agentId: 2 })).id
    await t.waitFor(() => assert.ok(calls(dir).at(-1)?.input.includes('待对账的制作')))
    await assert.rejects(request(`/board/${question.id}/answer`, { text, resume: true }))
  } finally {
    release.resolve()
    await legacy.close().catch(error => assert.match(error.message, process.platform === 'win32' ? /服务异常退出 1$/ : /SIGKILL/))
    if (process.platform === 'win32') assert.equal(readFileSync(join(dir, 'crashed-after'), 'utf8'), readFileSync(join(dir, 'crash-at'), 'utf8'))
  }
  const before = calls(dir).length
  writeFileSync(join(dir, 'crash-at'), JSON.stringify({ when: 'before', table: 'investments',
    condition: 'SELECT 1 FROM investments WHERE mailId IS NOT NULL' }))
  await assert.rejects(launch(dir, { preload: new URL('./continuation-crash.mjs', import.meta.url) }).then(app => app.close()), /服务启动失败/)
  const interrupted = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  try {
    assert.equal(interrupted.prepare('SELECT 1 FROM investments').get(), undefined)
    assert.equal(interrupted.prepare("SELECT state FROM continuations WHERE kind='answer'").get()?.state, 'ready')
  } finally { interrupted.close() }
  assert.equal(calls(dir).length, before)
  for (let pass = 0; pass < 2; pass++) {
    const app = await launch(dir)
    try {
      const tasks: Task[] = await app.request('/tasks')
      const task = tasks.find(t => t.id === taskId)!
      assert.equal(task.runs.length, 2)
      const resumed = await waitRun(app, task.runs[0].id, r => r.status === 'succeeded')
      assert.equal(tasks.flatMap(t => t.runs).find(r => r.id === lost)?.status, 'interrupted')
      assert.deepEqual(calls(dir).slice(before).map(c => c.input.includes(text)), [true])
      const read = async (id: number) => (await app.request(`/usage/mail/${id}`)).investment
      const work = await read(consultation)
      const thread = await read(topic)
      const next = await read(follow)
      assert.deepEqual([resumed.investment?.account, work?.account, thread?.account, next?.account],
        [`task:${taskId}`, `task:${taskId}`, `topic:${topic}`, `topic:${topic}`])
      assert.equal(resumed.investment?.urgency, 'unblock')
      assert.deepEqual(work, resumed.investment)
      assert.deepEqual(next, thread)
      const [queued] = await app.request('/mail')
      assert.equal(queued.status, 'queued')
      assert.equal(queued.investment.urgency, 'interactive')
    } finally { await app.close() }
  }
})
