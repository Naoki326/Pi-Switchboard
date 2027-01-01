import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { calls, launch, sessionFile } from './fixture.ts'
import { ownerView } from '../src/owner-view.ts'
import type { Task } from '../src/model.ts'

test('成员压缩后按原分工取得直属交回，父项与兄弟分支不混入，汇合不产生额外交付', { timeout: 22000 }, async t => {
  let requested = false
  const app = await launch(undefined, { beforeReply: async () => {
    const last = calls(app.dir).at(-1)!.input
    if (last.endsWith('本轮分工：叶乙')) {
      await app.request('/tasks/2/board', { kind: 'note', requestId: 'recent', text: '近期记录' + 'r'.repeat(82000) })
    }
    if (requested || !last.endsWith('只给乙的标记')) return
    const plan = (await child()).reviews.find(r => r.assignment === '方向乙' && r.resumedFrom)!
    await app.request(`/live/run/${plan.id}/compact`, {})
    requested = true
  } })
  t.after(app.close)
  const child = async () => (await app.request('/tasks') as Task[]).find(t => t.id === 2)!
  for (const name of ['负责人','甲','乙','丙','丁']) await app.request('/agents', { name, role: '原有职责', provider: 'lab', model: name === '负责人' ? 'lead' : 'scout' })
  await app.request('/tasks', { goal: '不得传入的父项材料' })
  await app.request('/tasks/1/children', { goal: '嵌套调查演练交回独立件两次汇合', criteria: '早期记录' + 'a'.repeat(40000), ownerAgentId: 1 })
  await app.request('/tasks/2/runs', { agentId: 1, requestId: 'start', transferId: (await child()).teamChanges[0].id,
    consultantIds: [2,3,4,5], autonomous: true })
  const task = await t.waitFor(async () => {
    const task = await child()
    assert.equal(task.runs.length, 2)
    assert.equal(task.runs[0].status, 'succeeded')
    return task
  }, { timeout: 15000 })
  assert.equal(requested, true)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const view = ownerView(db, 2)
  const leaf = task.reviews.find(r => r.assignment === '叶乙')!
  const other = task.reviews.find(r => r.assignment === '整理验收规则冲突')!
  const report = view.facts.runs.find(r => r.runId === leaf.id)!
  assert.ok(report.handback)
  assert.equal(view.native.deliveries.some(d => d.runId === leaf.id), false)
  const requests = calls(app.dir)
  const compacted = requests.filter(c => c.messages[0].content.includes('context summarization assistant'))
  t.diagnostic(JSON.stringify(requests.map(c => [c.input.length, c.input.slice(-25), c.messages[0].content.includes('context summarization assistant')])))
  assert.equal(compacted.length, 1)
  assert.doesNotMatch(JSON.stringify(compacted), /本轮职责事实：/)
  const resumed = requests.find(c => c.input.includes('按计划继续：补查乙') && !compacted.includes(c))!
  const section = resumed.messages[0].content.split('本轮职责事实：')[1]
  assert.match(JSON.stringify(resumed.messages), /模拟摘要：早期核对完毕/)
  assert.ok(section.includes(leaf.id) && section.includes(report.handback))
  assert.ok(!section.includes(other.id))
  assert.ok(Buffer.byteLength(section) <= 4096)
  assert.doesNotMatch(JSON.stringify(requests), /不得传入的父项材料/)
  const leader = requests.at(-1)!.messages[0].content
  assert.match(leader, /分工或内部交回作品 1 份/)
  assert.match(leader, /失败 1/)
  assert.match(leader, /工作台等待 0 项/)
  assert.equal(task.reviews.length, 9)
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /只给乙的标记/)
  assert.doesNotMatch(readFileSync(sessionFile(app.dir, leaf.sessionId!), 'utf8'), /本轮职责事实：/)
})
