import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { calls, launch, waitRun } from './fixture.ts'
import { receiptSource } from './owner-receipt-fixture.ts'
import { ownerView } from '../src/owner-view.ts'
import type { Mail } from '../src/mail.ts'
import type { Task } from '../src/model.ts'

function wire(dir: string) {
  return readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l).messages)
}

const question = '你负责的部分进展怎么样'
const marker = '本轮职责事实：'
test('同一签收贯穿公开分工、私下分工、成员互询与负责人汇合，局部失败不重复派发', { timeout: 30000 }, async t => {
  const app = await launch(undefined, { beforeReply: async () => {
    const latest = calls(app.dir).at(-1)!
    if (!latest.input.includes('按计划继续：首轮结束') || published) return
    const [task]: Task[] = await app.request('/tasks')
    const good = task.reviews.find(r => r.agentId === 2)!
    const bad = task.reviews.find(r => r.agentId === 3)!
    const common = { taskId: 1, at: Date.now(), kind: '核对', revision: 'v1', sequence: 1 }
    await post(app.url, { source: 'sample', rootId: 1, projectId: null, watermark: 1, coverage: 'partial', events: [
      { ...common, eventId: 'a', objectId: 'aa', runId: good.id, ref: 'ledger:aa', status: '签收' },
      { ...common, eventId: 'b', objectId: 'bb', runId: good.id, ref: 'ledger:bb', status: '差异待核', exception: true },
      { ...common, eventId: 'c', objectId: 'cc', runId: bad.id, ref: 'ledger:other', status: '源文件缺失', exception: true },
      { ...common, eventId: 'd', objectId: 'dd', ref: 'ledger:unassigned', status: '待指定', exception: true },
    ] })
    published = true
  } })
  t.after(app.close)
  let published = false
  const post = receiptSource(app.dir, 1, null)
  for (const name of ['主管','甲','乙','旁观者']) await app.request('/agents', { name, role: '核对登记', provider: 'lab', model: 'scout' })
  await app.request('/tasks', { goal: '协作归集演练' })
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: 1, participantIds: [4] })
  await app.request('/tasks/1/runs', { requestId: 'start', agentId: 1, consultantIds: [2,3], transferId: team.teamChanges[0].id, collaborate: true, autonomous: true })
  const task: Task = await t.waitFor(async () => {
    const [task]: Task[] = await app.request('/tasks')
    assert.equal(task.runs.length, 3)
    assert.equal(task.runs[0].status, 'succeeded')
    return task
  }, { timeout: 16000 })
  const requests = calls(app.dir)
  const mail: Mail[] = await app.request('/mail')
  const system = (call: typeof requests[number]) => String(call.messages[0].content)
  const contacts = requests.filter(c => c.input.startsWith('本次问题：'))
  const members = requests.filter(c => c.input.includes('本轮分工：'))
  t.diagnostic(JSON.stringify({ mail: mail.map(m => [m.fromId,m.agentId,m.question,m.status,m.answer?.slice(0,64)]),
    wire: requests.map(c => [c.input.slice(-24), Buffer.byteLength(system(c).split(marker)[1] ?? ''), system(c).includes('本人署名成功')]) }))
  assert.ok(published)
  assert.equal(task.reviews.length, 4)
  assert.equal(task.reviews.filter(r => r.status === 'failed').length, 1)
  assert.equal(task.reviews.filter(r => r.status === 'succeeded').length, 3)
  assert.deepEqual(task.runs.slice(0,2).map(r => r.resumedFrom), task.runs.slice(1).map(r => r.id))
  assert.equal(mail.length, 3)
  assert.deepEqual(mail.filter(m => m.question === question).map(m => m.fromId).sort(), [1,3])
  assert.equal(contacts.length, 3)
  assert.equal(requests.length, 10)
  const all = wire(app.dir)
  assert.equal(all.length, 14) // 10 initial requests, two dispatches and two returned consultations
  assert.equal(all.filter(messages => messages.at(-1).role === 'tool').length, 4)
  assert.equal(all.filter(messages => messages[0].content.includes(marker)).length, 8)
  assert.equal(all.filter(messages => messages[0].content.includes('本人署名成功')).length, 6)
  assert.match(JSON.stringify(all.at(-1).at(-1)), /ledger:aa/)
  assert.doesNotMatch(JSON.stringify(all.at(-1).at(-1)), /ledger:other|ledger:unassigned/)
  assert.equal(new Set(task.reviews.filter(r => r.agentId === 2).map(r => r.sessionId)).size, 2)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const view = ownerView(db, 1)
  assert.equal(view.facts.counts.total, 7)
  assert.equal(view.receipts.current.length, 4)
  assert.equal(db.prepare('SELECT count(*) n FROM pending_rounds').get()!.n, 0)
  const firstRun = task.reviews.find(r => r.assignment === '首轮抽样')!.id
  for (const call of contacts.concat(members.filter(c => c.input.includes('本轮分工：第二轮补查')))) {
    const section = system(call).split(marker)[1]
    assert.ok(section, call.input.slice(-40))
    assert.ok(Buffer.byteLength(section) <= 4096)
    assert.match(section, /签收/)
    assert.match(section, /差异待核/)
    assert.ok(section.includes(firstRun))
    assert.doesNotMatch(section, /other|unassigned|源文件缺失|待指定|本人署名成功/)
    assert.doesNotMatch(JSON.stringify(call.messages.slice(1)), /本轮职责事实：/)
  }
  for (const letter of mail) assert.match(letter.answer!, /ledger:aa/)
  const last = system(requests.findLast(c => c.input.includes('按计划继续：第二轮结束'))!)
  assert.match(last, /关联执行 7 次/)
  assert.match(last, /失败 1/)
  assert.match(last, /签收 1/)
  assert.match(last, /差异待核 1/)
  assert.match(last, /源文件缺失/)
  assert.doesNotMatch(last, /正在自动推进|本轮职责事实：/)
})

test('父项负责人只问一句，子项接手人能核实原交件和异常，不读取自己在兄弟任务的历史', async t => {
  const app = await launch()
  t.after(app.close)
  for (const name of ['主管','接手人','原作者']) await app.request('/agents', { name, role: '核对报表', provider: 'lab', model: 'scout' })
  await app.request('/tasks', { goal: '子项交接演练' })
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: 1, participantIds: [] })
  async function deliver(goal: string, agentId: number) {
    const child = await app.request('/tasks/1/children', { goal, ownerAgentId: agentId })
    const { id } = await app.request(`/tasks/${child.id}/runs`, { agentId, requestId: crypto.randomUUID() })
    await waitRun(app, id, r => r.status === 'succeeded')
    const task = (await app.request('/tasks') as Task[]).find(t => t.id === child.id)!
    await app.request(`/tasks/${child.id}/team`, { revision: task.teamChanges.at(-1)!.id, ownerAgentId: agentId === 2 ? 3 : 2, participantIds: [] })
    return { taskId: child.id, runId: id }
  }
  const a = await deliver('核实汇总表', 3)
  const b = await deliver('核实明细表', 2)
  await app.request(`/tasks/${a.taskId}/board`, { kind: 'note', requestId: 'mine', text: '汇总差额待核' })
  await app.request(`/tasks/${b.taskId}/board`, { kind: 'note', requestId: 'other', text: '旁支明细内容' })
  const event = { at: Date.now(), sequence: 1, revision: 'v3', kind: '报表', status: '金额有差异', exception: true }
  await receiptSource(app.dir, 1, null)(app.url, { rootId: 1, source: 'sample', projectId: null, coverage: 'partial', watermark: 1, events: [
    { ...a, ...event, eventId: 'a', objectId: 'a', ref: 'file:overview' },
    { ...b, ...event, eventId: 'b', objectId: 'b', ref: 'file:other' },
  ] })
  const { id } = await app.request('/tasks/1/runs', { agentId: 1, consultantIds: [2], requestId: 'consult', transferId: team.teamChanges[0].id, autonomous: true })
  const final = await waitRun(app, id, r => r.status === 'succeeded')
  assert.match(final.output, /file:overview/)
  assert.doesNotMatch(final.output, /file:other/)
  const requests = calls(app.dir)
  const inquiry = requests.find(c => c.input === '本次问题：' + question)!
  const data = JSON.parse(inquiry.messages[0].content.split(marker)[1])
  assert.equal(data.本人交件, 0)
  assert.equal(data.负责子项, 1)
  assert.equal(data.其中例外, 1)
  assert.ok(data.明细.some((r: { runId: string; author: number }) => r.runId === a.runId && r.author === 3))
  assert.ok(!JSON.stringify(inquiry).includes(b.runId))
  assert.match(JSON.stringify(inquiry), /汇总差额待核/)
  assert.doesNotMatch(JSON.stringify(inquiry), /file:other|核实明细表|旁支明细内容/)
  const submissions: string[] = []
  const forwarded = wire(app.dir).filter(messages => {
    const receipt = messages.at(-1)
    if (receipt.role !== 'tool') return true
    const [call] = messages.at(-2).tool_calls
    assert.equal(receipt.tool_call_id, call.id)
    if (call.function.name !== 'submit_delivery') return true
    assert.equal(receipt.content, '已记录本次提交，结束时核对原件。')
    const request = messages.at(-3)
    assert.equal(request.role, 'user')
    const input = typeof request.content === 'string' ? request.content : request.content.map((part: { text: string }) => part.text).join('')
    submissions.push(input.split('\n')[0])
    return false
  })
  assert.deepEqual(submissions, ['工作目标：核实汇总表', '工作目标：核实明细表'])
  assert.equal(forwarded.length, 5)
  assert.deepEqual(forwarded.map(messages => messages.at(-1).role), ['user', 'user', 'user', 'user', 'tool'])
  assert.equal(forwarded.at(-1).at(-2).tool_calls[0].function.name, 'consult')
  assert.match(forwarded.at(-1)[0].content, /金额有差异 2/)
  assert.match(JSON.stringify(forwarded.at(-1).at(-1)), /file:overview/)
})
