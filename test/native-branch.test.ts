import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { commandHistory, mailBranch } from '../src/extension-history.ts'
import { installMailSessions, openMailSession } from '../src/mail-session.ts'
import { reconcileMessages } from '../src/run-session.ts'
import type { Mail } from '../src/mail.ts'

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'branch-'))
  const db = new DatabaseSync(':memory:')
  t.after(() => { db.close(); rmSync(dir, { recursive: true }) })
  db.exec(`CREATE TABLE mail (id INTEGER PRIMARY KEY, agentId, taskId, runId, fromId, replyTo, question, status,
    sessionId, sessionFile, sessionLeaf, sessionMode, recovery);
    CREATE TABLE runs (id TEXT PRIMARY KEY, taskId, agentId, file, sessionId, cwd, sessionLeaf, status, endedAt);
    INSERT INTO mail(id,agentId,question,status) VALUES(1,7,'报价','succeeded');
    INSERT INTO mail(id,agentId,question,status,replyTo) VALUES(2,7,'继续','running',1)`)
  installMailSessions(db)
  const manager = SessionManager.create(dir, join(dir, 'sessions'))
  manager.appendCustomEntry('switchboard.mail.begin', 1)
  manager.appendMessage({ role: 'user', content: '报价', timestamp: Date.now() })
  const leaf = manager.appendCustomEntry('switchboard.mail', 1)
  manager.appendMessage({ role: 'user', content: '不应看到的旁支', timestamp: Date.now() })
  db.prepare('UPDATE mail SET sessionId=?, sessionFile=?, sessionLeaf=? WHERE id=1')
    .run(manager.getSessionId(), manager.getSessionFile()!, leaf)
  function reply() {
    const [parent, mail] = db.prepare('SELECT * FROM mail ORDER BY id').all() as unknown as Mail[]
    return openMailSession(db, dir, dir, mail, [parent])
  }
  return { db, dir, manager, reply }
}

test('旧信缺叶时命令不能读整份会话，已核实的回信只读自己的分支', t => {
  const { db, dir } = setup(t)
  const history = () => JSON.stringify(commandHistory(db, dir, undefined, 7, mailBranch(db, 1)))
  assert.match(history(), /报价/)
  assert.doesNotMatch(history(), /旁支/)
  db.exec('UPDATE mail SET sessionLeaf=NULL WHERE id=1')
  assert.equal(history(), '[]')
})

test('只有工作与成员，未指定执行时不能拿最近工作分支给扩展', t => {
  const { db, dir, manager } = setup(t)
  const leaf = manager.appendCustomEntry('switchboard.run', 'latest')
  db.prepare(`INSERT INTO runs VALUES ('latest',3,7,?,?,?,?,'succeeded',1)`)
    .run(manager.getSessionFile()!, manager.getSessionId(), dir, leaf)
  assert.deepEqual(commandHistory(db, dir, 3, 7), [])
})

test('中断私信只有 begin 而无可信结束位置时不沿用尾部', t => {
  const { db, reply } = setup(t)
  db.exec("UPDATE mail SET sessionLeaf=NULL, status='interrupted' WHERE id=1")
  const { manager, inherited } = reply()
  assert.deepEqual(manager.getBranch(), [])
  assert.equal(inherited, undefined)
  assert.match(String(db.prepare('SELECT recovery FROM mail WHERE id=2').get()!.recovery), /重建/)
})

for (const kind of ['mail', 'run']) test(`${kind} 写者中断后，早先同文件的成功锚也不能移交私有材料`, t => {
  const { db, dir, manager, reply } = setup(t)
  const file = manager.getSessionFile()!
  const original = readFileSync(file)
  if (kind === 'mail') {
    db.prepare("INSERT INTO mail(id,status,sessionId,sessionFile) VALUES(3,'interrupted',?,?)").run(manager.getSessionId(), file)
  } else {
    db.prepare("INSERT INTO runs(id,status,sessionId,file) VALUES('other','interrupted','different',?)").run(file)
  }
  const opened = reply()
  assert.equal(opened.inherited, undefined)
  assert.deepEqual(opened.manager.getBranch(), [])
  assert.match(String(db.prepare('SELECT recovery FROM mail WHERE id=2').get()!.recovery), /写入者/)
  assert.equal(commandHistory(db, dir, undefined, 7, mailBranch(db, 1)).length, 0)
  assert.deepEqual(readFileSync(file), original)
})

test('工作写者持有私聊路径时，不把串错范围的文件当成可复制的普通分叉', t => {
  const { db, dir, manager, reply } = setup(t)
  db.prepare("INSERT INTO runs(id,status,sessionId,file) VALUES('other','running',?,?)")
    .run(manager.getSessionId(), manager.getSessionFile()!)
  assert.equal(reply().inherited, undefined)
  assert.equal(commandHistory(db, dir, undefined, 7, mailBranch(db, 1)).length, 0)
})

test('成功标记归属之外的同级标签不进入分支', t => {
  const { manager, reply } = setup(t)
  const user = manager.getEntries().find(e => e.type === 'message')!
  manager.appendLabelChange(user.id, '旁支私有标签')
  const opened = reply()
  assert.equal(opened.inherited?.id, 1)
  assert.doesNotMatch(JSON.stringify(opened.manager.getEntries()), /旁支/)
})

test('核实送达只认本次输入，不能把文件尾当作可接续位置', t => {
  const { db, dir } = setup(t)
  const manager = SessionManager.create(dir, join(dir, 'sessions'))
  const hash = createHash('sha256').update('订单').digest('hex')
  const start = manager.appendCustomEntry('switchboard.attempt', { id: 'a', hash, changes: {} })
  const input = manager.appendMessage({ role: 'user', content: '订单', timestamp: Date.now() })
  manager.branch(start)
  manager.appendMessage({ role: 'user', content: '旁支', timestamp: Date.now() })
  db.exec('ALTER TABLE runs ADD COLUMN promptDeliveryState')
  db.prepare(`INSERT INTO runs VALUES ('a',3,7,?,?,?,NULL,'interrupted',1,'unknown')`)
    .run(manager.getSessionFile()!, manager.getSessionId(), dir)
  reconcileMessages(db, dir)
  const row = db.prepare('SELECT * FROM runs').get()!
  assert.equal(row.promptDeliveryState, 'received')
  assert.equal(row.sessionLeaf, input)
})
