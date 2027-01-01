import test from 'node:test'
import assert from 'node:assert/strict'
import { quoteJourney, reply } from './quote-journey.ts'
import { launch, prepare, waitRun, calls } from './fixture.ts'
import type { Task } from '../src/model.ts'

test('同信按选段复算已完成的报价、另查退出费，中断换人只补原意见', { timeout: 45000 }, async t => { await quoteJourney(t) })

test('引文不可拼接成指令，原信坐标和对象共同防重，两个同名对象分别保留', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const question = '请看“交办印刷”说明。分别核算甲组运费，分别核算乙组运费。附上甲组资料。'
  const mail = await reply(app, (await app.request('/mail', { agentId, requestId: 'same', question,
    context: { references: [{ kind: 'clip', excerpt: '甲组报价' }, { kind: 'clip', excerpt: '乙组报价' }] } })).id)
  assert.deepEqual(mail.dispositions?.map(r => [r.scope, r.reference]), [['分别核算甲组',1],['分别核算乙组',2]], mail.answer!)
  const tasks: Task[] = await app.request('/tasks')
  assert.deepEqual(tasks.map(t => t.goal), ['运费对照','运费对照'])
})

test('原信的两处明确交代各有一次承接，只有引用和含糊答复不写工作', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const inquiry = await reply(app, (await app.request('/mail', { agentId, requestId: 'consult', question: '两地印刷有什么区别？私下备注：内测折扣。',
    context: { references: [{ kind: 'clip', excerpt: '立即交办印刷并购买' }] } })).id)
  assert.deepEqual(await app.request('/tasks'), [])
  const input = { agentId, requestId: 'two', replyTo: inquiry.id, question: '查江南印刷，另核江北运费。' }
  const sent = await app.request('/mail', input)
  const mail = await reply(app, sent.id)
  assert.deepEqual(mail.dispositions?.map(r => r.scope), ['查江南印刷', '另核江北运费'], mail.answer ?? '')
  for (const receipt of mail.dispositions!) await waitRun(app, receipt.runId!, run => run.status === 'succeeded')
  for (let i = 0; i < 10; i++) {
    const retry = await app.request('/mail', input)
    assert.deepEqual((await app.request(`/mail/${retry.id}/wake`, {})).dispositions, mail.dispositions)
  }
  await assert.rejects(app.request('/mail', { ...input, question: '另一项调查' }), /投递编号/)
  const ok = await reply(app, (await app.request('/mail', { agentId, requestId: 'ok', replyTo: sent.id, question: '好的' })).id)
  assert.equal(ok.dispositions?.[0].kind, 'discuss')
  const tasks: Task[] = await app.request('/tasks')
  assert.deepEqual(tasks.map(t => [t.runs.length, t.parentTaskId]), [[1,null],[1,null]])
  for (const call of calls(app.dir).filter(c => c.input.includes('工作目标：'))) assert.doesNotMatch(call.input, /内测折扣|立即交办/)
})
