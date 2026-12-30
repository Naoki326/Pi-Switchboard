import assert from 'node:assert/strict'
import test from 'node:test'
import { calls, launch, prepare } from './fixture.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { workFact, workReference } from '../src/mail-work.ts'
import type { Mail } from '../src/mail.ts'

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
  await ask('根据这个工作的状态，下一步建议怎么做？', reply.id)
  const deadline = Date.now() + 20000
  while (!calls(app.dir).length && Date.now() < deadline) await delay(50)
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

test('工作摘要区分交付与发布，后续失败不抹掉上次成功，私有错误不对外发送', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE tasks(id,goal,projectId,acceptedAt,archivedAt); INSERT INTO tasks VALUES(7,'工作标题',1,'now',null);
    CREATE TABLE projects(id,name); INSERT INTO projects VALUES(1,'项目名');
    CREATE TABLE agents(id,name); INSERT INTO agents VALUES(1,'负责人甲');
    CREATE TABLE team_changes(id,taskId,kind,agentId); INSERT INTO team_changes VALUES(1,7,'transfer',1);
    CREATE TABLE board(taskId,kind,answer); CREATE TABLE pending_rounds(taskId);
    CREATE TABLE runs(id,taskId,status,revision,startedAt,rejectedAt,parentRunId); CREATE VIEW deliveries AS SELECT * FROM runs;
    INSERT INTO runs VALUES('r1',7,'succeeded','12345678',1,null,null),('r2',7,'succeeded','abcdef01',2,null,null);
    CREATE TABLE releases(runId,revision,status,message); INSERT INTO releases VALUES('r1','12345678','succeeded','私有信息');`)
  assert.match(workFact(db,7), /已验收[\s\S]*abcdef01[\s\S]*12345678 已上线[\s\S]*最新交付还没有成功上线记录/)
  db.exec("INSERT INTO releases VALUES('r2','abcdef01','conflict','私有信息')")
  assert.match(workFact(db,7), /合并冲突，未上线[\s\S]*上次成功上线：12345678/)
  db.exec("INSERT INTO releases VALUES('r2','abcdef01','succeeded','私有信息')")
  assert.match(workFact(db,7), /abcdef01 已上线/)
  assert.doesNotMatch(workFact(db,7), /合并冲突|私有信息/)
})
