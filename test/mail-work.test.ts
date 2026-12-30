import assert from 'node:assert/strict'
import test from 'node:test'
import { calls, launch, prepare } from './fixture.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { localWork, repairRequest, workFact, workReference } from '../src/mail-work.ts'
import type { Mail } from '../src/mail.ts'

async function waitForReply(app: Awaited<ReturnType<typeof launch>>, id: number) {
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    const mail: Mail = (await app.request('/mail')).find((m: Mail) => m.id === id)
    if (mail.status === 'succeeded') return mail
    assert.equal(mail.status, 'running', mail.error ?? '')
    await delay(50)
  }
  throw Error('等待模拟回信超时')
}

test('独立私聊按工作编号查上线状态，无须链接、不唤醒模型或执行发布；原话题能追问', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId, projectId } = await prepare(app)
  const goal = '同一项目从指定代码版本新建工作'
  for (let i = 1; i <= 7; i++) await app.request('/tasks', { goal: i === 7 ? goal : '其他工作', projectId })
  await app.request('/tasks/7/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const ask = async (question: string, replyTo?: number) => {
    const mail = await app.request('/mail', { question, agentId, replyTo, requestId: crypto.randomUUID() })
    assert.equal(mail.status, 'queued')
    return app.request(`/mail/${mail.id}/wake`, {})
  }
  const reply = await ask('#7 已经上线了吗')
  assert.ok(reply.answer?.includes(goal), `未认出 #7，状态=${reply.status}，回复=${reply.answer}`)
  assert.match(reply.answer, /没有上线记录/)
  assert.equal(reply.sessionId, null)
  assert.equal(reply.taskId, null)
  assert.match((await ask('现在呢？', reply.id)).answer, /#7.*同一项目/)
  assert.match((await ask('＃7 是哪个工作？')).answer, /同一项目/)
  assert.match((await ask('#71 上线了吗？')).answer, /找不到.*#71/)
  assert.equal(calls(app.dir).length, 0)
  const task = (await app.request('/tasks')).find((item: { id: number }) => item.id === 7)
  assert.equal(task.runs.length, 0)
  assert.equal(task.board.length, 0)
  const analysis = await ask('根据这个工作的状态，下一步建议怎么做？', reply.id)
  await waitForReply(app, analysis.id)
  const input = calls(app.dir)[0].input
  assert.ok(input.includes(goal) && input.includes('工作台没有上线记录'))
  assert.ok(!input.includes(app.project) && !input.includes('其他工作'))
})

test('只引用当前分支用户的编号，换编号覆盖旧编号，不从模型回复、颜色或链接锚点选工作', () => {
  const ref = (q: string) => workReference(q, undefined, () => undefined)
  assert.deepEqual(ref('工作 ＃７ 上线了没？'), { ids: [7], lookup: true })
  assert.deepEqual(ref('请对比 #5 和 #7 的进展'), { ids: [5,7], lookup: false })
  assert.deepEqual(ref('https://example.org/#7 #123abc').ids, [])
  assert.equal(ref('先不要上线 #7').lookup, false)
  assert.equal(ref('#7 为什么合并失败？').lookup, false)
  const prior: Mail = {
    id: 1, agentId: 1, replyTo: null, taskId: null, runId: null, fromId: null, fromName: '我', toName: '北辰',
    provider: 'lab', model: 'scout', status: 'succeeded', createdAt: '', sessionId: null, error: null,
    question: '#7 已经上线了吗', answer: '可以参考 #5',
  }
  assert.deepEqual(workReference('现在呢？', prior, () => undefined).ids, [7])
  assert.deepEqual(workReference('#6 呢？', prior, () => undefined).ids, [6])
})

test('私聊核对原始交办：工单范围不替换工作，工具只读所指工作，不带其他工作、黑板或文件', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId, projectId } = await prepare(app)
  await app.request('/tasks', { goal: '其他工作', context: '无关交办内容' })
  await app.request('/tasks', { goal: '团队复核', projectId, context: 'GitHub #39–43 是独立工作与转交', criteria: '按测试证据逐项确认' })
  await app.request('/tasks/2/board', { kind: 'note', text: '黑板内部备注', requestId: crypto.randomUUID() })
  const ask = async (question: string, replyTo?: number) => {
    const mail = await app.request('/mail', { agentId, question, replyTo, requestId: crypto.randomUUID() })
    await app.request('/mail/' + mail.id + '/wake', {})
    return waitForReply(app, mail.id)
  }
  const first = await ask('#2 是哪个工作？')
  const next = await ask('你提到的 #39-43 指的是issue吗', first.id)
  const final = await ask('那你查一下啊', next.id)
  assert.match(final.answer!, /GitHub #39–43 是独立工作与转交/)
  assert.match(final.answer!, /按测试证据逐项确认/)
  assert.doesNotMatch(final.answer!, /无关交办内容|黑板内部备注|订单看板/)
  assert.doesNotMatch(calls(app.dir).at(-1)!.input, /找不到工作 #39/)
  assert.match(final.answer!, /只能查看本分支用户指明的工作/)
  const other = await ask('那你查一下啊')
  assert.doesNotMatch(other.answer!, /GitHub #39/)
  const ref = (q: string) => workReference(q, first, () => undefined).ids
  for (const q of ['#39–43 指什么', 'GitHub #39', 'issue #39', '工单 #39', '你提到的 #39 是 issue 吗']) assert.deepEqual(ref(q), [2], q)
  assert.deepEqual(ref('工作 #3 是从 issue 里分析的吗'), [3])
})

test('工作摘要区分交付与发布，后续失败不抹掉上次成功，私有错误不对外发送', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE tasks(id,goal,projectId,acceptedAt,archivedAt,cycle,canceledAt); INSERT INTO tasks VALUES(7,'工作标题',1,'now',null,0,null);
    CREATE TABLE projects(id,name); INSERT INTO projects VALUES(1,'项目名');
    CREATE TABLE agents(id,name); INSERT INTO agents VALUES(1,'负责人甲');
    CREATE TABLE team_changes(id,taskId,kind,agentId); INSERT INTO team_changes VALUES(1,7,'transfer',1);
    CREATE TABLE pending_questions(taskId,kind,answer); CREATE TABLE pending_rounds(taskId);
    CREATE TABLE runs(id,taskId,status,revision,startedAt,rejectedAt,parentRunId,cycle); CREATE VIEW deliveries AS SELECT * FROM runs;
    INSERT INTO runs VALUES('r1',7,'succeeded','12345678',1,null,null,0),('r2',7,'succeeded','abcdef01',2,null,null,0);
    ALTER TABLE runs ADD COLUMN deliveryCommit TEXT;
    UPDATE runs SET deliveryCommit='de12345678' WHERE id='r2';
    CREATE TABLE releases(runId,revision,status,message,git); INSERT INTO releases VALUES('r1','12345678','succeeded','私有信息','{"commit":"aa12345678","pushed":true}');`)
  assert.match(workFact(db,7), /已验收[\s\S]*abcdef01[\s\S]*12345678 已上线[\s\S]*最新交付还没有成功上线记录/)
  assert.match(workFact(db,7), /私有交付提交：de12345678[\s\S]*正式集成 aa12345678 · 已推送/)
  db.exec("INSERT INTO releases VALUES('r2','abcdef01','conflict','私有信息',null)")
  assert.match(workFact(db,7), /合并冲突，未上线[\s\S]*上次成功上线：12345678/)
  db.exec("INSERT INTO releases VALUES('r2','abcdef01','succeeded','私有信息',null)")
  assert.match(workFact(db,7), /abcdef01 已上线/)
  assert.doesNotMatch(workFact(db,7), /合并冲突|私有信息/)
  db.exec(`UPDATE tasks SET acceptedAt=NULL,cycle=1; UPDATE runs SET status='failed' WHERE id='r2'`)
  assert.match(workFact(db,7), /进行中[\s\S]*abcdef01 已上线/)
  db.exec(`INSERT INTO runs VALUES('r3',7,'failed',null,3,null,null,1,null)`)
  assert.match(workFact(db,7), /最近执行失败/)
  db.exec("UPDATE tasks SET canceledAt='now'")
  assert.match(workFact(db,7), /已取消/)
  db.exec('UPDATE tasks SET canceledAt=NULL')
  db.exec(`INSERT INTO runs VALUES('review',7,'running',null,4,null,'r1',1,null)`)
  assert.match(workFact(db,7), /进行中/)
})

test('合并路由：工作台开发请求和环境修复请求交给收件成员；对现有工作的查找与控制仍本地答复', () => {
  const local = (q: string) => localWork(q, undefined, () => undefined, () => [])
  const titles = [{ id: 9, goal: '推进工作台验收流程改进：验收只锁定当次交付版本' }]
  const named = (q: string) => localWork(q, undefined, () => undefined, () => titles)
  // “工作台” contains “工作”. A request to develop the workbench itself must reach
  // the recipient for a handoff card instead of a lookup or control receipt.
  for (const q of ['推进工作台验收流程改进：验收只锁定当次交付版本，已验收工作可补充意见、重新打开或继续推进。', '改进工作台验收流程，项目先不要选',
    '只调研工作台验收流程', '改进库存查询项目的工作台验收流程', '优化客服工作台验收流程', '工作台验收流程优化，先建个档，等通知再开始',
    '请改进工作台验收流程', '工作 #1 工作台验收流程按交接推进']) assert.equal(local(q), undefined, q)
  // Explicit searches, status checks and unambiguous control verbs keep their free local answer.
  assert.match(JSON.stringify(local('查工作：工作台验收流程')), /"candidates":false/)
  assert.equal(named('把工作台验收流程改进转交给青禾')?.action, 'transfer')
  assert.equal(named('归档工作台验收流程改进')?.action, 'archive')
  assert.ok(named('工作台验收流程改进的进度')?.candidates)
  assert.equal(local('验收工作 #5')?.action, 'accept')
  assert.deepEqual(local('工作 ＃７ 上线了没？'), { ids: [7], action: undefined, questionId: undefined })
  // A repair request needs the recipient's repair path, never a "continue" receipt.
  for (const q of ['帮我修好这项工作的环境，让原负责人接着做。', '帮工作 #5 修好环境让原负责人继续', '工作 #5 请修好环境继续推进']) {
    assert.equal(repairRequest(q), true, q)
    assert.equal(local(q), undefined, q)
  }
  // A repair addressed in a letter keeps selecting that work for follow-ups, like a handoff card.
  const repaired = { id: 3, fromId: null, runId: null, replyTo: null, repairTaskId: 5, question: '帮工作 #5 修好环境让原负责人继续', answer: '已核对并关联。' } as Mail
  assert.deepEqual(workReference('现在怎么样？', repaired, () => undefined).ids, [5])
  // A failed or ambiguous search remains a boundary, before any earlier repair or card.
  const boundary = { ...repaired, repairTaskId: null, work: { ids: [], candidates: true } } as Mail
  assert.deepEqual(workReference('现在怎么样？', boundary, () => undefined).ids, [])
})
