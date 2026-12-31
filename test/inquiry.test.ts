import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { Mail } from '../src/mail.ts'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import { assignOwner, seed } from './artifact-fixture.ts'

test('无代码版本的已验收独立报告：交付人只回信，不改工作或验收', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const { agentId } = await prepare(app)
  const { id } = await request('/tasks', { goal: '无缓存断网实验' })
  const root = `/tasks/${id}`
  const run = await request(root + '/runs', { agentId, requestId: 'report' })
  const report = await waitRun(app, run.id, r => r.status === 'succeeded')
  assert.ok(!report.revision)
  await request(root + '/accept', { runId: report.id })
  const [before] = await request('/tasks')
  const question = '能解释一下首次启动的证据吗？'
  const sent = await request(root + '/inquiry', { requestId: 'ask', runId: report.id, question })
  const letter: Mail = await t.waitFor(async () => {
    const [mail] = await request('/mail')
    assert.equal(mail.status, 'succeeded', mail.error)
    return mail
  }, { timeout: 10000 })
  assert.equal(letter.id, sent.id)
  assert.equal(letter.taskId, id)
  assert.equal(letter.runId, report.id)
  assert.equal(letter.agentId, agentId)
  assert.ok(letter.answer)
  const prompt = calls(app.dir).at(-1)!.input
  assert.ok(prompt.includes(report.output) && prompt.includes(question))
  const modelRequest = JSON.parse(readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n').at(-1)!)
  // Pi's isolated JavaScript sandbox is not a work or project tool.
  assert.ok((modelRequest.tools ?? []).every((tool: { function: { name: string } }) => tool.function.name === 'codemode'))
  const [after] = await request('/tasks')
  assert.deepEqual({ ...after, consultations: before.consultations }, before)
})

test('引用不属于原工作或交付人已删除，分别说明原因，不转投负责人或最新交付', async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const owner = await assignOwner(app)
  const { request } = app
  const ask = (runId: string) => request('/tasks/1/inquiry', { runId, requestId: runId, question: '为什么？', agentId: owner.id })
  await assert.rejects(ask('foreign'), /找不到.*交付/)
  await request('/agents/1/delete', {})
  await assert.rejects(ask('report'), /交付人.*(删除|不可用)/)
  assert.deepEqual(await request('/mail'), [])
  assert.equal(calls(app.dir).length, 0)
})
