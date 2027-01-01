import test, { after } from 'node:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerProject } from '../src/project-resources.ts'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import type { Mail } from '../src/mail.ts'
import { isReleaseCommand, addressedRelease } from '../src/release-command.ts'
import { followupQueue } from '../src/release-followup.ts'
import { releaseStore } from '../src/releases.ts'

const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'release-board-')))
after(() => rmSync(project, { recursive: true, force: true }))

function fixture() {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE projects(id INTEGER PRIMARY KEY,name);
    CREATE TABLE project_resources(id INTEGER PRIMARY KEY,projectId,revision,path,identity,removed DEFAULT 0);
    CREATE TABLE tasks(id,projectId,acceptedAt,closedAt TEXT); INSERT INTO tasks(id,projectId) VALUES(5,1),(6,2);
    CREATE TABLE runs(id TEXT PRIMARY KEY,taskId,revision,access,rejectedAt,startedAt);
    CREATE VIEW deliveries AS SELECT * FROM runs WHERE id<>'not-a-delivery';
    CREATE TABLE revisions(runId); CREATE TABLE board(taskId,runId,kind,author,text,createdAt);
    CREATE TABLE mail(id INTEGER PRIMARY KEY,status,answer); INSERT INTO mail VALUES(3,'queued',NULL);
    CREATE TABLE team_changes(id INTEGER PRIMARY KEY,taskId,kind,agentId); INSERT INTO team_changes VALUES(1,5,'transfer',1);
    INSERT INTO runs VALUES ('a',5,'12345678','develop',NULL,1),('b',5,'23456789','develop',NULL,2),
      ('c',6,'34567890','develop',NULL,3),('d',5,'45678901','develop','today',4),
      ('not-a-delivery',5,'56789012','develop',NULL,5),('review',5,'67890123','inspect',NULL,6);
    ALTER TABLE runs ADD COLUMN cwd;
    INSERT INTO revisions SELECT id FROM runs;`)
  registerProject(db, { name: '工作台', path: project })
  db.prepare("UPDATE runs SET cwd=CASE taskId WHEN 5 THEN ? ELSE '/other' END").run(project)
  db.exec(`CREATE TABLE run_sources AS SELECT r.id runId,t.projectId id,r.cwd path,t.projectId resourceId,1 revision
    FROM runs r JOIN tasks t ON t.id=r.taskId`)
  return { db, store: releaseStore(db, project) }
}

const mail: Mail = { id: 3, status: 'queued', agentId: 1, fromId: null, runId: null, fromName: '我', toName: '顾衡',
  taskId: null, question: '直接上线 #5 1234567', answer: null, replyTo: null, provider: 'test', model: 'test', createdAt: '', sessionId: null, error: null }

test('只识别用户单独发出的明确命令，不从提问、否定、引用或模糊描述推断授权', () => {
  for (const text of ['直接给我上线啊','上线','请上线此版本','部署到正式环境']) assert.ok(isReleaseCommand(text))
  for (const text of ['不上线','可以上线吗','上线？','“直接给我上线”','测试以后再上线','他说上线 #5','上线 #5 然后删除','上线 #5 ../foo']) {
    assert.ok(!isReleaseCommand(text) && !addressedRelease(text))
  }
  assert.deepEqual(addressedRelease('上线 #5 12345678'), { taskId: 5, prefix: '12345678' })
})

test('仅明确授权才交给当前负责人，重放不加授权，验收后不再补充', () => {
  const { db, store } = fixture()
  const question = '上线 #5 1234567，冲突交给你处理'
  assert.equal(addressedRelease(question + '吗'), null)
  assert.equal(addressedRelease('先别' + question), null)
  assert.equal(addressedRelease('上线 #5')?.repair, undefined)
  assert.equal(store.direct({ ...mail, question }), true)
  assert.equal(store.next()?.repairTransferId, 1)
  assert.throws(() => store.direct(mail), /另一版本/)
  store.update(String(store.next()?.id), 'conflict', '合并冲突，已启动补充')
  assert.match(String(db.prepare('SELECT answer FROM mail').get()?.answer), /已启动补充/)
  db.exec("INSERT INTO team_changes VALUES(2,5,'transfer',2)")
  assert.throws(() => store.enqueue(5,'a','12345678','x',undefined,1), /负责人/)
  db.exec("UPDATE tasks SET acceptedAt='now',closedAt='now' WHERE id=5")
  assert.throws(() => store.enqueue(5,'a','12345678','x',undefined,2), /已结束的工作不能启动冲突补充/)
  store.enqueue(5,'a','12345678','x')
  assert.equal(store.next()?.repairTransferId,null)
  db.close()
})

test('发布固定到所属工作与正式源码交付，拒绝冒用、错版、复核和重复提交', () => {
  const { db, store } = fixture()
  for (const [id,version] of [['b','12345678'],['c','34567890'],['d','45678901'],['not-a-delivery','56789012'],['review','67890123']]) {
    assert.throws(() => store.enqueue(5,id,version,'x'))
  }
  assert.throws(() => store.enqueue(6,'c','34567890','x'))
  assert.throws(() => releaseStore(db, undefined).enqueue(5,'a','12345678','x'))
  db.exec('UPDATE tasks SET projectId=1 WHERE id=6')
  assert.throws(() => store.enqueue(6,'c','34567890','moved'))
  const id = store.enqueue(5,'a','12345678','x')
  assert.equal(store.enqueue(5,'a','12345678','x'), id)
  assert.throws(() => store.enqueue(5,'a','12345678','y'))
  assert.throws(() => store.enqueue(5,'b','23456789','x'))
  assert.equal(store.next()?.runId, 'a')
  assert.equal(store.forTask(5)('a').release?.status,'queued')
  db.close()
})

test('仅负责人收到直接指令可请求指定版，排队与结果分别回到原工作和私聊', () => {
  const { db, store } = fixture()
  assert.equal(store.direct({...mail, fromId: 2, runId: 'a'}),false)
  assert.equal(store.direct({...mail, question: '能否上线 #5'}),false)
  assert.throws(() => store.direct({...mail, agentId: 2}))
  assert.throws(() => store.direct({...mail, question: '上线 #5 ffffffff'}))
  assert.equal(store.direct(mail), true)
  assert.equal(store.next()?.runId, 'a')
  const id = String(store.next()?.id)
  store.update(id,'switching','切换中')
  store.update(id,'rolled_back','已回滚测试版本')
  assert.match(String(db.prepare('SELECT answer FROM mail').get()?.answer), /12345678.*回滚/)
  assert.equal(db.prepare('SELECT count(*) n FROM board WHERE taskId=5 AND runId=\'a\'').get()?.n,2)
  assert.equal(store.next(),undefined)
  db.close()
})

const operator = { repo: 'Naoki326/Pi-Switchboard', branch: 'master', stewardId: 5, steward: '周序' }
const gitResult = { ...operator, state: 'pending' as const, commit: 'a'.repeat(40), base: 'b'.repeat(40), message: '待推送', pushed: false }
test('公开操作绑定请求和指定版本，既不把工作编号当工单也不复用发包授权', t => {
  const { db, store } = fixture()
  t.after(() => db.close())
  assert.throws(() => store.enqueue(5,'a','12345678','a',undefined,null,5), /未绑定/)
  const enabled = releaseStore(db,project,() => operator)
  const issue = (number?: number, tag?: string) => enabled.enqueue(5,'a','12345678','x',undefined,null,number,tag)
  assert.throws(() => issue(-1),/正整数/)
  assert.throws(() => issue(42,'v1.0'),/版本/)
  const id = issue(42,'v1.0.0')
  assert.equal(issue(42,'v1.0.0'),id)
  assert.throws(() => issue(43,'v1.0.0'),/另一版本/)
  assert.throws(() => issue(42),/另一版本/)
  assert.deepEqual(JSON.parse(String(enabled.next()!.gitPlan)), { ...operator, issue:42, tag:'v1.0.0' })
  enabled.update(String(id),'rolled_back','已恢复')
  enabled.direct(mail)
  assert.deepEqual(JSON.parse(String(enabled.next()!.gitPlan)),operator)
  assert.equal(enabled.forTask(5)('a').release?.git,undefined)
})
test('确认上线后才执行一次，推送成功后发包失败可重试，重启不重放，回执归原话题', async t => {
  const { db } = fixture()
  t.after(() => db.close())
  db.exec('ALTER TABLE board ADD COLUMN agentId INTEGER')
  const store = releaseStore(db,project,() => operator)
  const id = String(store.enqueue(5,'a','12345678','x',3,null,undefined,'v1.0.0'))
  const history: boolean[] = []
  const queue = () => followupQueue(db,project,() => operator, fn => fn(),async (_, job, pushed) => {
    history.push(job.pushed)
    assert.equal(job.taskId,5)
    if (!job.pushed) { pushed(); throw Error('发包中断') }
    return '源码包已发布'
  })
  const q = queue()
  await q.pump(); assert.deepEqual(history,[])
  store.update(id,'succeeded','已上线',{ ...gitResult,tag:'v1.0.0' })
  await Promise.all([q.pump(),q.pump()])
  const last = () => store.forTask(5)('a').release!
  assert.equal(last().status,'succeeded')
  assert.equal(last().git.pushed,true)
  assert.equal(last().git.state,'failed')
  assert.match(String(db.prepare('SELECT answer FROM mail').get()?.answer), /已推送.*发包中断/)
  const restarted = queue()
  await restarted.pump(); assert.deepEqual(history,[false])
  restarted.retry(id)
  assert.throws(() => restarted.retry(id))
  await restarted.pump()
  assert.deepEqual(history,[false,true])
  assert.equal(last().git.state,'pushed')
  assert.equal(db.prepare('SELECT agentId FROM board ORDER BY rowid DESC LIMIT 1').get()!.agentId,5)
  assert.throws(() => restarted.retry(id))
})
