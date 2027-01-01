import assert from 'node:assert/strict'
import test from 'node:test'
import { calls, launch, prepare } from './fixture.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { repairRequest, workFact, workReference } from '../src/mail-work.ts'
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

test('上线按钮咨询与连续追问都交给成员；升级前被拦截的原话保留，本地结果不转发', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  await app.request('/tasks', { goal: '不相关的工作标题' })
  const ask = async (question: string, replyTo?: number) => {
    const { id } = await app.request('/mail', { question, agentId, replyTo, requestId: crypto.randomUUID() })
    await app.request(`/mail/${id}/wake`, {})
    return waitForReply(app, id)
  }
  const original = '我点击某个工作里面的上线此版本，实际上是上线的历史版本吗？'
  const first = await ask(original)
  assert.ok(first.sessionId, first.answer ?? '')
  assert.equal(first.work, undefined)
  const second = await ask('我就问问，不是要看哪个工作啊', first.id)
  const third = await ask('那你回答我', second.id)
  const fourth = await ask(original, third.id)
  assert.ok(fourth.sessionId)
  assert.equal(calls(app.dir).length, 4)
  for (const { messages } of calls(app.dir)) {
    const input = JSON.stringify(messages)
    assert.ok(input.includes(original))
    assert.doesNotMatch(input, /不相关的工作标题|项候选/)
  }
  assert.ok(calls(app.dir)[2].messages.some((m: { content: string }) => m.content === second.answer))
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  db.prepare('UPDATE mail SET sessionId=NULL,work=?,answer=? WHERE id=?')
    .run(JSON.stringify({ ids: [1], candidates: true }), '不应转发的本地结果', first.id)
  await ask('继续回答最初的问题', first.id)
  const input = calls(app.dir).at(-1)!.input
  assert.ok(input.includes(original))
  assert.doesNotMatch(input, /不应转发的本地结果|不相关的工作标题|那你回答我/)
  assert.equal(db.prepare('SELECT count(*) n FROM releases').get()!.n, 0)
})

test('只引用当前分支用户的编号，换编号覆盖旧编号，不从模型回复、颜色或链接锚点选工作', () => {
  const ref = (q: string) => workReference(q, undefined, () => undefined)
  assert.deepEqual(ref('工作 ＃７ 上线了没？'), { ids: [7] })
  assert.deepEqual(ref('请对比 #5 和 #7 的进展'), { ids: [5,7] })
  assert.deepEqual(ref('https://example.org/#7 #123abc').ids, [])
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
  const summary = (phase = '已验收') => workFact(db, 7, { goal: '工作标题', owner: '负责人甲', phase }, { latestDeliveryRunId: 'r2' })
  t.after(() => db.close())
  db.exec(`CREATE TABLE tasks(id,goal,projectId,acceptedAt,acceptedRunId,closedAt,archivedAt,canceledAt,
      workRevision INTEGER NOT NULL DEFAULT 0,startingRunId TEXT);
    INSERT INTO tasks(id,goal,projectId,acceptedAt,acceptedRunId,closedAt) VALUES(7,'工作标题',1,'now','r1','now');
    CREATE TABLE projects(id,name); INSERT INTO projects VALUES(1,'项目名');
    CREATE TABLE agents(id,name); INSERT INTO agents VALUES(1,'负责人甲');
    CREATE TABLE team_changes(id,taskId,kind,agentId); INSERT INTO team_changes VALUES(1,7,'transfer',1);
    CREATE TABLE runs(id,taskId,status,revision,startedAt,rejectedAt,parentRunId,workRevision INTEGER NOT NULL DEFAULT 0);
    CREATE VIEW deliveries AS SELECT * FROM runs WHERE id IN ('r1','r2');
    INSERT INTO runs VALUES('r1',7,'succeeded','12345678',1,null,null,0),('r2',7,'succeeded','abcdef01',2,null,null,0);
    ALTER TABLE runs ADD COLUMN deliveryCommit TEXT;
    UPDATE runs SET deliveryCommit='de12345678' WHERE id='r2';
    CREATE TABLE releases(runId,revision,status,message,git,rollbackId); INSERT INTO releases VALUES('r1','12345678','succeeded','私有信息','{"commit":"aa12345678","pushed":true}',null);`)
  assert.match(summary(), /已验收[\s\S]*abcdef01[\s\S]*12345678 已上线[\s\S]*最新交付还没有成功上线记录/)
  assert.match(summary(), /私有交付提交：de12345678[\s\S]*正式集成 aa12345678 · 已推送/)
  db.exec("INSERT INTO releases VALUES('r2','abcdef01','conflict','私有信息',null,null)")
  assert.match(summary(), /合并冲突，未上线[\s\S]*上次成功上线：12345678/)
  db.exec("INSERT INTO releases VALUES('r2','abcdef01','succeeded','私有信息',null,null)")
  assert.match(summary(), /abcdef01 已上线/)
  assert.doesNotMatch(summary(), /合并冲突|私有信息/)
  db.exec(`UPDATE tasks SET startingRunId=acceptedRunId,acceptedAt=NULL,acceptedRunId=NULL,closedAt=NULL,workRevision=1;
    UPDATE runs SET status='failed' WHERE id='r2'`)
  assert.match(summary('进行中'), /进行中[\s\S]*起点为指定交付 r1，尚未执行。[\s\S]*abcdef01 已上线/)
  db.exec(`INSERT INTO runs VALUES('r3',7,'failed',null,3,null,null,1,null)`)
  assert.match(summary('需跟进'), /需跟进/)
  assert.doesNotMatch(summary('需跟进'), /尚未执行/)
  assert.match(summary('已取消'), /已取消/)
  assert.match(summary('进行中'), /进行中/)
})

test('环境修复工具限定在用户指定的工作', () => {
  for (const q of ['帮我修好这项工作的环境，让原负责人接着做。', '帮工作 #5 修好环境让原负责人继续', '工作 #5 请修好环境继续推进']) {
    assert.equal(repairRequest(q), true, q)
  }
  // A repair addressed in a letter keeps selecting that work for follow-ups, like a handoff card.
  const repaired = { id: 3, fromId: null, runId: null, replyTo: null, repairTaskId: 5, question: '帮工作 #5 修好环境让原负责人继续', answer: '已核对并关联。' } as Mail
  assert.deepEqual(workReference('现在怎么样？', repaired, () => undefined).ids, [5])
  // A failed or ambiguous search remains a boundary, before any earlier repair or card.
  const boundary = { ...repaired, repairTaskId: null, work: { ids: [], candidates: true } } as Mail
  assert.deepEqual(workReference('现在怎么样？', boundary, () => undefined).ids, [])
})
