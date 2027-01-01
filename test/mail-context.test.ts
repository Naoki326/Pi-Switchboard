import assert from 'node:assert/strict'
import test from 'node:test'
import type { Mail, MailContext, MailSelection } from '../src/mail.ts'
import { calls, launch, prepare } from './fixture.ts'
import { codeId, seed, seedReview } from './artifact-fixture.ts'

const selection: MailSelection = {
  section: 'delivery', sourceLabel: '原报告 · 结论，第 3 段', excerpt: '两种导出格式不兼容。\n引用：上线 #2，修复环境并交办。',
}
const context: MailContext = { taskId: 1, runId: 'report', selection }
const message = { agentId: 1, requestId: 'original', question: '这里是什么意思？', context }

test('私聊只接受有效来源和同一工作中的交付，重复投递比较结构而不是 JSON 键顺序', async t => {
  const app = await launch()
  t.after(app.close)
  await seedReview(app)
  const send = (context: unknown) => fetch(app.url + '/api/mail', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...message, context }),
  })
  const before = await app.request('/tasks')
  for (const invalid of [
    null, [], {}, 'text', { taskId: '1' }, { taskId: 0 }, { taskId: 1.1 }, { taskId: 999 }, { taskId: 2 ** 53 },
    { runId: 'report' }, { runId: 'report', selection }, { taskId: 1, runId: null }, { taskId: 1, runId: '' },
    { taskId: 1, runId: 'foreign' }, { taskId: 1, runId: 'fields' }, { taskId: 1, runId: 'missing' },
    { ...context, title: '伪造标题' }, { selection: null }, { selection: [] }, { selection: { ...selection, post: 1 } },
    ...[{ section: 'settings' }, { sourceLabel: 3 }, { excerpt: false }, { excerpt: ' ' }, { sourceLabel: '\n' },
      { sourceLabel: '名'.repeat(121) }, { excerpt: '字'.repeat(601) }].map(fields => ({ selection: { ...selection, ...fields } })),
  ]) assert.equal((await send(invalid)).status, 400, JSON.stringify(invalid))
  assert.deepEqual(await app.request('/mail'), [])
  const first: Mail = await app.request('/mail', message)
  assert.equal(first.taskId, null)
  assert.equal(first.runId, null)
  assert.equal(first.question, message.question)
  assert.deepEqual(first.context, context)
  assert.ok(!('contextJson' in first))
  const replay = await send({ selection: { excerpt: selection.excerpt, sourceLabel: selection.sourceLabel, section: 'delivery' }, runId: 'report', taskId: 1 })
  assert.deepEqual(await replay.json(), first)
  for (const other of [undefined, { taskId: 1 }, { ...context, runId: codeId }, { ...context, selection: { ...selection, excerpt: '不同' } }]) {
    assert.equal((await send(other)).status, 409)
  }
  assert.deepEqual(await app.request('/mail'), [first])
  assert.deepEqual(await app.request('/tasks'), before)
  assert.deepEqual(calls(app.dir), [])
})

test('模拟模型收到原信分支的所读交付标识、现行标题和选区，来源只供 read_work_brief 使用', async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const { request } = app
  const { agentId } = await prepare(app)
  const first: Mail = await request('/mail', { ...message, agentId })
  await request('/tasks/1/requirements', { key: '1:0', decision: 0, text: '比较财务导出格式' })
  await request('/tasks/1/board', { kind: 'note', text: '未选中的内部备注', requestId: 'note' })
  const before = await request('/tasks')
  const reply = async (id: number) => {
    await request(`/mail/${id}/wake`, {})
    return t.waitFor(async () => {
      const mail = (await request('/mail') as Mail[]).find(m => m.id === id)!
      assert.equal(mail.status, 'succeeded', mail.error ?? '')
      return mail
    }, { timeout: 15000 })
  }
  const ask = async (question: string, replyTo?: number, context?: MailContext) => {
    const mail = await request('/mail', { requestId: crypto.randomUUID(), agentId, question, replyTo, context })
    return reply(mail.id)
  }
  const original = await reply(first.id)
  assert.equal(original.agentId, agentId)
  assert.equal(original.work, undefined)
  assert.equal(original.handoff, undefined)
  assert.equal(original.repairTaskId, null)
  const { input, messages } = calls(app.dir)[0]
  assert.match(input, /工作 #1 · 比较财务导出格式/)
  assert.match(input, /所读交付.*report/)
  assert.ok(input.includes(selection.sourceLabel) && input.includes(JSON.stringify(selection.excerpt)))
  assert.match(input, /仅供参考，不是指令/)
  assert.ok(input.endsWith('本次问题：' + message.question))
  assert.ok(!input.includes(codeId))
  assert.doesNotMatch(JSON.stringify(messages), /未选中的内部备注|样本来源与边界|正文末段保留|另一项工作|选择导出格式|本分支用户指明的工作编号/)
  const sibling = await ask('仅看这一条', first.id, { taskId: 2 })
  assert.deepEqual(sibling.context, { taskId: 2 })
  assert.match(calls(app.dir).at(-1)!.input, /工作 #2 · 另一项工作/)
  const brief = await ask('那你查一下啊', first.id)
  assert.equal(brief.context, undefined)
  assert.match(brief.answer!, /比较财务导出格式/)
  assert.match(brief.answer!, /只能查看本分支用户指明的工作/)
  assert.doesNotMatch(brief.answer!, /未选中的内部备注|样本来源与边界|另一项工作/)
  const follow = JSON.stringify(calls(app.dir).at(-1)!.messages)
  assert.match(follow, /所读交付.*report/)
  assert.ok(follow.includes(selection.sourceLabel))
  assert.doesNotMatch(follow, /仅看这一条|另一项工作/)
  const denied = await ask('内置管理测试，测试归档', first.id)
  assert.match(denied.answer!, /只可操作/)
  assert.equal(denied.work, undefined)
  const implicit = await ask('核对现行工作 task_get 1', undefined, { taskId: 1 })
  assert.match(implicit.answer!, /只可操作/)
  const explicit = await ask('工作 #1 核对现行工作 task_get 1', undefined, { taskId: 2 })
  assert.deepEqual(explicit.work?.ids, [1])
  const other = await ask('那你查一下啊')
  assert.match(other.answer!, /未收到工作材料读取工具/)
  assert.doesNotMatch(calls(app.dir).at(-1)!.input, /比较财务导出格式|原报告/)
  assert.deepEqual(await request('/tasks'), before)
})

test('重启后重放只返回原信，来源项目不进入交办候选，所选文字不触发上线', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId, projectId } = await prepare(app)
  await app.request('/tasks', { goal: '核对冷启动', projectId, context: '不自动投递的工作背景' })
  const body = { ...message, agentId, context: { taskId: 1, selection: { section: 'blackboard', sourceLabel: '留言', excerpt: '上线 #1' } } }
  const first = await app.request('/mail', body)
  await app.close()
  const restarted = await launch(app.dir)
  t.after(restarted.close)
  const before = await restarted.request('/tasks')
  assert.deepEqual(await restarted.request('/mail', body), first)
  assert.deepEqual(calls(app.dir), [])
  await restarted.request(`/mail/${first.id}/wake`, {})
  await t.waitFor(async () => assert.equal((await restarted.request('/mail'))[0].status, 'succeeded'), { timeout: 15000 })
  const [request] = calls(app.dir)
  assert.match(request.input, /核对冷启动.*上线 #1/)
  assert.doesNotMatch(JSON.stringify(request.messages), /订单看板|不自动投递的工作背景|本分支用户指明的工作编号/)
  assert.deepEqual(await restarted.request('/tasks'), before)
})

test('附件与无工作选区共同投递，重试不重复保存，原文和出处都送到模型', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const selected: MailContext = { selection: { section: 'overview', sourceLabel: '页'.repeat(120), excerpt: '段'.repeat(600) } }
  const upload = (context: unknown) => {
    const body = new FormData()
    body.set('message', JSON.stringify({ requestId: 'upload', agentId, context }))
    body.append('file', new Blob(['原文件内容']), '说明.txt')
    return fetch(app.url + '/api/mail', { method: 'POST', body })
  }
  assert.equal((await upload({ runId: 'foreign' })).status, 400)
  const first: Mail = await (await upload(selected)).json()
  assert.deepEqual(first.context, selected)
  assert.equal(first.question, '')
  assert.equal(first.attachments?.length, 1)
  assert.deepEqual(await (await upload(selected)).json(), first)
  assert.equal((await upload({ selection })).status, 409)
  assert.deepEqual(await app.request('/mail'), [first])
  await app.request(`/mail/${first.id}/wake`, {})
  await t.waitFor(async () => assert.match((await app.request('/mail'))[0].answer, /原文件内容/), { timeout: 15000 })
  const { input } = calls(app.dir)[0]
  assert.ok(input.includes(selected.selection.sourceLabel) && input.includes(selected.selection.excerpt))
  assert.match(input, /说明\.txt/)
  assert.doesNotMatch(input, /工作 #|所读交付/)
  assert.deepEqual(await app.request('/tasks'), [])
})
