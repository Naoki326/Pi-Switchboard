import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { installMailSessions, openMailSession } from '../src/mail-session.ts'
import { openRunSession } from '../src/run-session.ts'
import type { Mail } from '../src/mail.ts'

const pin = { environment: 'pi-1-tools-a', method: 'none' }
function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const dir = mkdtempSync(join(tmpdir(), 'handoff-'))
  t.after(() => { db.close(); rmSync(dir, { recursive: true }) })
  db.exec(`CREATE TABLE mail (id INTEGER PRIMARY KEY, agentId DEFAULT 7, taskId, runId, fromId, replyTo, question,
    status DEFAULT 'running', sessionId, provider DEFAULT 'lab', model DEFAULT 'scout', role DEFAULT '咨询', choice, codexFast DEFAULT 0);
    CREATE TABLE runs (id TEXT PRIMARY KEY, taskId DEFAULT 3, agentId DEFAULT 7, status DEFAULT 'running',
      file, sessionId, sessionLeaf, sessionFrom, retryOf, contextLost, ownerChangeId DEFAULT 1, promptDeliveryState,
      sourceRunId, access, cwd, parentRunId, resumedFrom, assignment, transferId, role, provider DEFAULT 'lab',
      model DEFAULT 'selected', choice, recovery, feedback, revokedAt, autonomous DEFAULT 0, intent, replyTo);
    CREATE TABLE continuations(runId);
    CREATE TABLE internal_runs(runId);
    CREATE TABLE run_resources(runId,resourceId,revision);
    CREATE TABLE team_changes(id INTEGER PRIMARY KEY, taskId, kind, agentId);
    INSERT INTO mail(id,question) VALUES(1,'订单')`)
  installMailSessions(db)
  installMailSessions(db)
  function open(id: number, revision = pin) {
    const rows = db.prepare('SELECT * FROM mail WHERE id<=? ORDER BY id DESC').all(id) as unknown as Mail[]
    return openMailSession(db, dir, dir, rows[0], rows.slice(1), revision)
  }
  function peer(session: string, id: number) {
    const file = join(dir, 'isolated.jsonl')
    writeFileSync(file, session)
    const manager = SessionManager.open(file, dir)
    manager.appendCustomEntry('switchboard.mail.begin', id)
    manager.appendMessage({ role: 'user', content: `第${id}次`, timestamp: Date.now() })
    manager.appendCustomEntry('demo.plugin', { id })
    manager.appendCustomEntry('switchboard.mail', id)
    return {
      manager,
      async entries() { return { entries: manager.getEntries(), leafId: manager.getLeafId() } },
      async close() {},
    }
  }
  async function first() {
    const opened = open(1)
    const lease = opened.handoff(() => {})
    assert.ok(!lease.session.includes(dir))
    const remote = peer(lease.session, 1)
    const restored = await lease.reclaim(remote)
    assert.deepEqual(restored.getBranch(), remote.manager.getBranch())
    const file = String(db.prepare('SELECT sessionFile FROM mail WHERE id=1').get()!.sessionFile)
    assert.deepEqual(SessionManager.open(file, dir).getBranch(), restored.getBranch())
    db.prepare("UPDATE mail SET sessionLeaf=?,status='succeeded' WHERE id=1").run(restored.getLeafId())
    db.exec("INSERT INTO mail(id,question,replyTo) VALUES(2,'再问',1)")
    return { file, restored }
  }
  return { db, dir, open, peer, first }
}

test('原生 Pi 独立文件回环，关后重开保留插件与确定叶，复用需要匹配修订', async t => {
  const { open, peer, first } = setup(t)
  const { restored: prior } = await first()
  const next = open(2)
  assert.equal(next.inherited?.id, 1)
  assert.equal(next.manager.getSessionId(), prior.getSessionId())
  const lease = next.handoff(() => {})
  assert.match(lease.session, /demo.plugin/)
  const remote = peer(lease.session, 2)
  const restored = await lease.reclaim(remote)
  assert.equal(restored.getLeafId(), remote.manager.getLeafId())
  assert.deepEqual(restored.getBranch(), remote.manager.getBranch())
  await assert.rejects(lease.reclaim(remote))
  assert.throws(() => next.handoff(() => {}))
})

for (const field of ['environment', 'method']) test(`${field} 修订已换，旧信可查看但不复用私有过程`, async t => {
  const { first, open, db } = setup(t)
  const old = await first()
  const next = open(2, { ...pin, [field]: 'changed' })
  assert.equal(next.inherited, undefined)
  assert.deepEqual(next.manager.getEntries(), [])
  assert.equal(db.prepare('SELECT question FROM mail WHERE id=1').get()!.question, '订单')
  assert.match(readFileSync(old.file, 'utf8'), /demo.plugin/)
})

test('只切自动压缩的预设能接续，但移交后改预设不能回写', async t => {
  const { db, first, open, peer } = setup(t)
  const set = db.prepare('UPDATE mail SET choice=? WHERE id=?')
  const base = JSON.stringify({ id: 'base', name: '基础', options: { flags: {} } })
  set.run(base, 1)
  await first()
  set.run(JSON.stringify({ id: 'keep', name: '保留原文', options: { flags: {}, compaction: false } }), 2)
  const next = open(2)
  assert.equal(next.inherited?.id, 1)
  const lease = next.handoff(() => {})
  set.run(base, 2)
  await assert.rejects(lease.reclaim(peer(lease.session, 2)), /写入者/)
})

test('未收回就关闭失败，不能依据成功状态复用旧材料', async t => {
  const { open, peer, db } = setup(t)
  const opened = open(1)
  const lease = opened.handoff(() => {})
  const remote = peer(lease.session, 1)
  remote.close = async () => { throw Error('未回收') }
  await assert.rejects(lease.reclaim(remote), /未回收/)
  assert.ok(!existsSync(String(db.prepare('SELECT sessionFile FROM mail WHERE id=1').get()!.sessionFile)))
  db.exec("UPDATE mail SET status='succeeded',sessionLeaf='stale'; INSERT INTO mail(id,replyTo) VALUES(2,1)")
  assert.equal(open(2).inherited, undefined)
})

test('Pi 全量压缩以自身为保留位置，核实回写后仍可接续', async t => {
  const { open, db, peer } = setup(t)
  const lease = open(1).handoff(() => {})
  const remote = peer(lease.session, 1)
  const marker = remote.manager.getEntries().at(-2)!
  remote.manager.branch(marker.id)
  remote.manager.appendCompaction('订单报价已核实', null, 234)
  const leaf = remote.manager.appendCustomEntry('switchboard.mail', 1)
  const selected = remote.manager.getBranch(leaf)
  remote.entries = async () => JSON.parse(JSON.stringify({ entries: selected, leafId: leaf }))
  await lease.reclaim(remote)
  db.prepare("UPDATE mail SET status='succeeded', sessionLeaf=? WHERE id=1").run(leaf)
  db.exec('INSERT INTO mail(id,replyTo) VALUES(2,1)')
  const next = open(2)
  assert.equal(next.inherited?.id, 1)
  assert.match(next.handoff(() => {}).session, /订单报价已核实/)
})

const staleDispatch: Record<string, string> = {
  '普通委派已撤回': "UPDATE runs SET revokedAt='stopped'",
  '无直接派发凭据': "UPDATE runs SET intent=json_remove(intent,'$.direct')",
  '自动安排': 'UPDATE runs SET autonomous=1',
  '没有私信来源的分工': "UPDATE runs SET assignment='旧安排'",
  '私信派发缺少委派内容': "UPDATE runs SET intent=json_set(intent,'$.direct','delegate')",
  '继承答复': 'UPDATE runs SET replyTo=1',
  '轮次汇合': "UPDATE runs SET resumedFrom='prior'",
  '分工子执行': "UPDATE runs SET parentRunId='prior'",
  '旧负责人推进': 'UPDATE runs SET transferId=1',
  '旧安排接续': "INSERT INTO continuations VALUES('old')",
  '旧执行重试': "UPDATE runs SET retryOf='first'",
  '内部工位': "INSERT INTO internal_runs VALUES('old')",
  '借用其他任务的任期': 'UPDATE team_changes SET taskId=4',
}
for (const change of ['转交再转回', '资源修订改变', '原负责人处理意见时转交', '成员意见撤回后转交', '转交时更换署名成员',
  '任期内分工转交', ...Object.keys(staleDispatch)]) test(`${change}，原工作写者在关闭时失效`, async t => {
  const { db, dir } = setup(t)
  const owner = change === '原负责人处理意见时转交' ? 7 : 8
  db.prepare("INSERT INTO team_changes VALUES(1,3,'transfer',?)").run(owner)
  const stale = staleDispatch[change]
  const feedback = stale || ['转交再转回', '资源修订改变'].includes(change) ? null : JSON.stringify({ id: 'old', ownerAgentId: owner })
  db.prepare("INSERT INTO runs(id,feedback,transferId) VALUES('old',?,?)").run(feedback, change === '任期内分工转交' ? 1 : null)
  db.exec("INSERT INTO run_resources VALUES('old',12,2)")
  if (stale) db.exec(`UPDATE runs SET intent='{"decisions":"3:0@0","direct":"task"}', promptDeliveryState='received'`)
  const opened = await openRunSession(db, dir, dir, 'old', t.signal, pin)
  const lease = opened.handoff(() => {})
  const file = join(dir, 'work.jsonl')
  writeFileSync(file, lease.session)
  const manager = SessionManager.open(file, dir)
  manager.appendCustomEntry('switchboard.attempt', { id: 'old', hash: 'h', changes: {} })
  manager.appendMessage({ role: 'user', content: '旧任期', timestamp: Date.now() })
  const leafId = manager.appendCustomEntry('switchboard.run', 'old')
  await assert.rejects(lease.reclaim({
    async entries() { return { entries: manager.getEntries(), leafId } },
    async close() {
      if (change === '资源修订改变') return db.exec('UPDATE run_resources SET revision=3')
      if (stale) db.exec(stale)
      if (change === '成员意见撤回后转交') db.exec("UPDATE runs SET revokedAt='stopped'")
      if (change === '转交时更换署名成员') db.exec('UPDATE runs SET agentId=10')
      db.exec("INSERT INTO team_changes VALUES(2,3,'transfer',9)")
      if (change === '转交再转回') db.exec("INSERT INTO team_changes VALUES(3,3,'transfer',8)")
    },
  }), /任期|写入者/)
  assert.equal(existsSync(String(db.prepare('SELECT file FROM runs').get()!.file)), false)
  if (change !== '转交再转回') return
  db.exec(`UPDATE runs SET status='stopped';
    INSERT INTO runs(id,ownerChangeId,sessionFrom) VALUES('back',3,'old');
    INSERT INTO runs(id,agentId,ownerChangeId,sessionFrom) VALUES('new',8,3,'old')`)
  for (const id of ['back', 'new']) {
    const next = await openRunSession(db, dir, dir, id, t.signal, pin)
    assert.deepEqual(next.manager.getBranch(), [])
    assert.match(String(db.prepare('SELECT recovery FROM runs WHERE id=?').get(id)!.recovery), /私有/)
  }
})

test('转交前未派发的独立意见不能凭旧任期新领会话', async t => {
  const { db, dir } = setup(t)
  db.exec(`INSERT INTO team_changes VALUES(1,3,'transfer',8),(2,3,'transfer',9);
    INSERT INTO runs(id,feedback) VALUES('late','{"id":"late","ownerAgentId":8}')`)
  await assert.rejects(openRunSession(db, dir, dir, 'late', t.signal, pin), /任期/)
  assert.equal(db.prepare('SELECT count(*) AS n FROM session_handoffs').get()!.n, 0)
})

test('同一收件人不同根信不能拿另一话题的 manager', async t => {
  const { first, open, db } = setup(t)
  await first()
  db.exec('UPDATE mail SET replyTo=NULL WHERE id=2')
  assert.throws(() => open(2), /分支/)
})

test('移交后遗留的宿主读者不能给正在接续的文件追加条目', async t => {
  const { first, open, peer } = setup(t)
  const prior = await first()
  const opened = open(2)
  const lease = opened.handoff(() => {})
  const remote = peer(lease.session, 2)
  opened.manager.appendCustomEntry('demo.late', '遗留引用')
  prior.restored.appendCustomEntry('demo.late', '遗留引用')
  assert.doesNotMatch(readFileSync(prior.file, 'utf8'), /遗留引用/)
  const restored = await lease.reclaim(remote)
  assert.deepEqual(restored.getBranch(), remote.manager.getBranch())
})

for (const fault of ['异枝', '旧叶', '前缀被改', '换收件人', '别封回信', '已停止', '后写入', '取回中断', '任期失效', '原题被换', '丢失占用']) {
  test(`隔离回执${fault}，关闭后不得写回`, async t => {
    const { first, open, peer, db } = setup(t)
    const { file, restored: old } = await first()
    const original = readFileSync(file, 'utf8')
    let closed = false
    const lease = open(2).handoff(() => { if (fault === '任期失效' && closed) throw Error('失效') })
    const remote = peer(lease.session, fault === '别封回信' ? 5 : 2)
    const receipt = await remote.entries()
    if (fault === '异枝') receipt.entries.at(-1)!.parentId = null
    if (fault === '旧叶') receipt.leafId = old.getLeafId()
    if (fault === '前缀被改') receipt.entries[0].timestamp = '2000-01-01T00:00:00Z'
    remote.entries = async () => {
      if (fault === '取回中断') throw Error('断连')
      return receipt
    }
    remote.close = async () => {
      if (fault === '换收件人') db.exec('UPDATE mail SET agentId=9 WHERE id=2')
      if (fault === '原题被换') db.exec('UPDATE mail SET replyTo=NULL WHERE id=2')
      if (fault === '丢失占用') db.exec("DELETE FROM session_handoffs WHERE kind='mail' AND owner='2'")
      if (fault === '已停止') db.exec("UPDATE mail SET status='stopped' WHERE id=2")
      if (fault === '后写入') appendFileSync(file, 'late')
      closed = true
    }
    await assert.rejects(lease.reclaim(remote))
    assert.equal(closed, true)
    assert.equal(readFileSync(file, 'utf8'), original + (fault === '后写入' ? 'late' : ''))
  })
}
