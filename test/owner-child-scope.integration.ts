import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { ownerReading, stillResponsible } from '../src/control-host.ts'
import type { Mail } from '../src/mail.ts'
import { ownerScope } from '../src/owner-scope.ts'
import { ownerWindow } from '../src/owner-view.ts'
import { historicalDeliveries } from './historical-deliveries.ts'
import { calls, launch } from './fixture.ts'

test('父负责人按标题或编号只读指定子项，追问不混入兄弟或冒领署名', { timeout: 25000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  for (const name of ['林深', '方乔', '唐宁']) await request('/agents', { name, role: '核对账目', provider: 'lab', model: 'scout' })
  await request('/tasks', { goal: '财务导出' })
  await request('/tasks/1/team', { revision: 0, ownerAgentId: 1, participantIds: [] })
  await request('/tasks/1/children', { goal: '核实汇总表', ownerAgentId: 2 })
  await request('/tasks/1/children', { goal: '校验税额', ownerAgentId: 3 })
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const run = db.prepare(`INSERT INTO runs(id,requestId,taskId,executor,agentId,startedAt,endedAt,status,output)
    VALUES (:id,:id,:task,:name,:agent,:at,:at,'succeeded','核对完成')`)
  const at = new Date(Date.now() - 1000).toISOString()
  run.run({ id: 'ledger-v1', task: 2, name: '方乔', agent: 2, at })
  run.run({ id: 'ledger-v2', task: 2, name: '方乔', agent: 2, at })
  run.run({ id: 'review', task: 2, name: '林深', agent: 1, at })
  run.run({ id: 'tax', task: 3, name: '唐宁', agent: 3, at })
  historicalDeliveries(db, ['ledger-v1', 'ledger-v2', 'review', 'tax'])
  const queue = (question: string, replyTo?: number): Promise<Mail> => request('/mail', { agentId: 1, requestId: crypto.randomUUID(), question, replyTo })
  const ask = async (question: string, replyTo?: number) => finish((await queue(question, replyTo)).id)
  async function finish(id: number) {
    await request(`/mail/${id}/wake`, {})
    return t.waitFor(async () => {
      const mail: Mail = (await request('/mail')).find((m: Mail) => m.id === id)
      assert.equal(mail.status, 'succeeded', mail.error ?? '')
      return mail
    }, { timeout: 5000, interval: 25 })
  }
  const questions = ['只问子任务『核实汇总表』的进展如何？', '只问子任务 #2 的进展']
  const queued = await queue(questions[0])
  await t.test('查证只返回指定子项，任何一边交接、重开或脱离后旧读取失效', () => {
    const scope = ownerScope(db, queued, [])
    assert.equal(scope.kind, 'selected')
    const binding = { ...scope, agentId: queued.agentId }
    const read = ownerReading(db, binding, 'test', ownerWindow(''))
    assert.match(read.text, /#2 核实汇总表 · 负责人 成员 #2/)
    assert.match(read.text, /本人署名成功 1 次/)
    assert.doesNotMatch(read.text, /唐宁|税额|tax|财务导出/)
    const page = () => read.page({ category: 'runs' })
    assert.deepEqual(page().rows.map(r => r.taskId), [2, 2, 2])
    for (const sql of [
      'UPDATE tasks SET workRevision=17 WHERE id=1', 'UPDATE tasks SET workRevision=18 WHERE id=2',
      'UPDATE tasks SET parentTaskId=NULL WHERE id=2',
      ...[1, 2].map(id => `INSERT INTO team_changes(taskId,kind,agentId,name,note,createdAt)
        VALUES(${id},'transfer',3,'唐宁','','${at}'),(${id},'transfer',${id},'原人','','${at}')`),
    ]) {
      db.exec('SAVEPOINT change; ' + sql)
      try {
        assert.equal(stillResponsible(db, binding), false, sql)
        assert.throws(page, /旧读取已失效/)
      } finally { db.exec('ROLLBACK TO change; RELEASE change') }
    }
  })
  for (const question of questions) {
    await t.test(question, async () => {
      const first = await ask(question)
      for (const mail of [first, await ask('详细点', first.id)]) {
        assert.equal(mail.answer, '仅模拟接收，不代作判断。')
        assert.doesNotMatch(mail.answer!, /唐宁|税额|tax|财务导出|已变化/)
      }
      const prompt = JSON.stringify(calls(app.dir).at(-1)!.messages)
      assert.match(prompt, /#2 核实汇总表 · 负责人 成员 #2/)
      assert.match(prompt, /林深（本人） 执行过 #2/)
      assert.doesNotMatch(prompt, /唐宁|税额|财务导出/)
    })
  }
  await t.test('工作页带父项所读交付时，点名子项仍不得带出兄弟', async () => {
    run.run({ id: 'overall', task: 1, name: '林深', agent: 1, at: new Date().toISOString() })
    historicalDeliveries(db, ['overall'])
    for (const question of ['只问子任务 #2 的整体进展', '只问子任务『核实汇总表』的进展如何？']) {
      const { id } = await request('/mail', { agentId: 1, requestId: crypto.randomUUID(), question, context: { taskId: 1, runId: 'overall' } })
      const answer = (await finish(id)).answer!
      assert.match(JSON.stringify(calls(app.dir).at(-1)!.messages), /#2 核实汇总表/)
      assert.doesNotMatch(answer, /唐宁|税额|tax|财务导出|已变化/)
      assert.doesNotMatch(JSON.stringify(calls(app.dir).at(-1)!.messages), /唐宁|税额|tax/)
    }
  })
  await t.test('从父项发问时不可按子项标题跳到本人另一个项目的分工', async () => {
    await request('/tasks', { goal: '独立审计' })
    await request('/tasks/4/team', { revision: 0, ownerAgentId: 3, participantIds: [] })
    await request('/tasks/4/children', { goal: '员工报销', ownerAgentId: 1 })
    for (const context of [{ taskId: 1 }, { taskId: 1, runId: 'overall' }]) {
      const question = '只问子任务『员工报销』的进展如何？'
      assert.equal(ownerScope(db, { ...queued, context, question }, []).kind, 'stale')
    }
  })
  const first = await ask(questions[0])
  const reset = await ask('另起话题，你最近做了什么？', first.id)
  await ask('详细点', reset.id)
  for (const call of calls(app.dir).slice(-2)) assert.doesNotMatch(JSON.stringify(call.messages), /本轮工作事实：|本人署名成功/)
  for (const ownerAgentId of [3, 2]) {
    const revision = db.prepare("SELECT max(id) AS id FROM team_changes WHERE taskId=2 AND kind='transfer'").get()!.id
    await request('/tasks/2/team', { revision, ownerAgentId, participantIds: [] })
  }
  assert.match((await finish(queued.id)).answer!, /已变化/)
  assert.match((await ask('详细点', first.id)).answer!, /已变化/)
})
