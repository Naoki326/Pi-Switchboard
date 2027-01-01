import assert from 'node:assert/strict'
import { join } from 'node:path'
import { constants, DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { Mail } from '../src/mail.ts'
import { workReference } from '../src/mail-work.ts'
import { ownerScope } from '../src/owner-scope.ts'
import { calls, launch } from './fixture.ts'
import { questions, times } from './owner-dialog.ts'
import { seedOwner } from './owner-fixture.ts'

const title = '样片制作与编审核对'
const other = '财务导出'
const none = { kind: 'none' }
const stale = { kind: 'stale' }

function letter(question: string, fields: Partial<Mail> = {}): Mail {
  return { id: 201, agentId: 1, replyTo: null, taskId: null, runId: null, fromId: null, fromName: '我',
    toName: '成员1', provider: 'lab', model: 'scout', question, answer: null, status: 'queued',
    createdAt: times[0], sessionId: null, error: null, ...fields }
}

test('负责人私聊只读定位', { timeout: 30000 }, async t => {
  const app = await launch()
  try {
    seedOwner(app.dir)
    const first: Mail = await app.request('/mail', { requestId: 'owner', agentId: 1, question: questions[0], context: { taskId: 7 } })
    const read = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
    try {
      const branch: Mail[] = []
      for (const [index, question] of questions.entries()) {
        const mail = index ? letter(question, { id: index + 1, replyTo: index, createdAt: times[index] }) : first
        const scope = ownerScope(read, mail, branch)
        assert.equal(scope.kind, 'selected', question)
        assert.ok(scope.via)
        assert.deepEqual(scope, { kind: 'selected', taskId: 7, transferId: 1, cycle: 0, goal: title, via: scope.via })
        assert.deepEqual(workReference(question, branch[0], id => branch.find(m => m.id === id)).ids, [])
        branch.unshift(mail)
      }
      assert.deepEqual(calls(app.dir), [])
    } finally { read.close() }
  } finally { await app.close() }

  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  function ask(question: string, branch: Mail[] = [], fields: Partial<Mail> = {}) {
    return ownerScope(db, letter(question, { replyTo: branch[0]?.id ?? null, ...fields }), branch)
  }
  function selected(scope: ReturnType<typeof ownerScope>, taskId: number) {
    assert.equal(scope.kind, 'selected')
    assert.equal(scope.taskId, taskId)
    return scope
  }
  function transfer(id: number, agentId: number | null = 1, at = times[0]) {
    db.prepare(`INSERT INTO team_changes(taskId,kind,agentId,name,note,createdAt) VALUES(?,'transfer',?,'成员','',?)`).run(id, agentId, at)
  }
  function add(id: number, goal: string) {
    db.prepare("INSERT INTO tasks(id,goal,creator,owner,createdAt) VALUES(?,?,'我','我',?)").run(id, goal, times[0])
    transfer(id)
  }
  const source = letter(questions[0], { id: 1, context: { taskId: 7 } })
  const follow = '说详细点'
  const overview = '整体进展如何'
  await t.test('唯一责任按顶层判断，点名单项不扩到父任务或兄弟', () => {
    for (const question of [overview, '这几天你做了什么？', '工作量有多少', '目前卡在哪里？', '为什么没动', '下一步怎么安排？', '团队交付了哪些成果？',
      '为什么没有继续推进？', '哪些成果已经交付？', '哪些事情还没有完成？', '接下来准备怎么办？']) {
      selected(ask(question), 7)
    }
    selected(ask(follow, [letter(overview, { id: 1 })]), 7)
    selected(ask('任务编号：１６ 进展如何？'), 16)
    selected(ask('样片工作线16进展怎么样？'), 16)
    selected(ask(overview, [], { context: { taskId: 16 } }), 16)
    assert.deepEqual(ask('工作 #8 进展怎样'), stale)
    assert.deepEqual(ask(overview, [], { agentId: 4 }), none)
  })
  await t.test('无来源闲聊不推测工作，已绑定分支保持范围，操作和独立咨询除外', () => {
    for (const question of ['你好', '谢谢！', '这几天天气怎么样？', '你是谁？', '进度条怎么写？', '启动 #7', '请归档工作 #7',
      '你做了什么菜', '你最近读了什么书', '你打算做什么饭', '继续推进财务导出', '帮我更新进度', '把工作 #7 归档', '工作 #7 转交给成员4',
      '工作 #7 核对现行工作 task_get 7', '请把整体进展如何翻译成英语']) {
      assert.deepEqual(ask(question), none, question)
      if (['你好', '谢谢！', '你是谁？', '你做了什么菜', '你最近读了什么书', '你打算做什么饭'].includes(question)) {
        selected(ask(question, [source]), 7)
      } else assert.deepEqual(ask(question, [source]), none, question)
    }
    assert.deepEqual(ask(follow), none)
    assert.deepEqual(ask(overview, [], { taskId: 7, runId: 'original' }), none)
    assert.deepEqual(ask(overview, [], { fromId: 2 }), none)
    const delivery = db.prepare('SELECT id FROM deliveries WHERE taskId=8 AND agentId=1 LIMIT 1').get()!
    const version = { taskId: 8, runId: String(delivery.id) }
    assert.deepEqual(ask(overview, [], { context: version }), none)
    assert.deepEqual(ask(follow, [letter(overview, { id: 2, context: version }), source]), none)
    assert.deepEqual(ask(overview, [], { context: { taskId: 99999 } }), stale)
    assert.deepEqual(ask('工作 #98765 进度如何', [source]), stale)
    for (const foreign of ['项目 #16', 'GitHub Issue #16', 'PR #16', '工单 #16', '成员 #16', '邮件 #16']) {
      assert.deepEqual(ask(foreign + ' 进度如何'), none, foreign)
    }
  })
  add(100, other)
  await t.test('同一成员多个责任不猜最近一项；本轮点名、来源和分支分别生效', () => {
    assert.deepEqual(ask(overview), { kind: 'choices', titles: [title, other] })
    assert.deepEqual(ask('工作 #7 和工作 #100 的进展'), { kind: 'choices', titles: [title, other] })
    selected(ask('财务导出进度如何', [source], { context: { taskId: 7 } }), 100)
    selected(ask('换到财务导出', [letter(follow, { id: 2, replyTo: 1 }), source]), 100)
    selected(ask('工作 #100 进展', [source], { context: { taskId: 7 } }), 100)
    selected(ask(overview, [source], { context: { taskId: 100 } }), 100)
    const left = letter('那财务导出呢？', { id: 2, replyTo: 1 })
    const right = letter('工作 #16 进度如何', { id: 3, replyTo: 1 })
    for (const question of [follow, '具体点', '为什么没动', '我问的是你自己', '这几天你干了什么？']) {
      selected(ask(question, [left, source]), 100)
      selected(ask(question, [right, source]), 16)
      selected(ask(question, [source]), 7)
    }
    const unbound = letter(overview, { id: 4 })
    selected(ask(other, [unbound]), 100)
    selected(ask(follow, [letter(other, { id: 5, replyTo: 4 }), unbound]), 100)
    for (const change of ['换个话题', '另起话题', '换一个话题', '切换话题', '另起一个新话题', '说点别的', '聊点别的', '先不谈这个工作', '先不说这个了']) {
      assert.deepEqual(ask(`${change}，你最近做了什么？`, [source]), none, change)
      assert.deepEqual(ask(follow, [letter(change, { id: 4 }), source]), none, change)
    }
  })
  await t.test('选区、附件、模型答复与单次工具读取不表示用户选择', () => {
    const mention = letter('好的', { id: 2, replyTo: 1, answer: '工作 #100 财务导出', work: { ids: [100] },
      attachments: [{ id: 1, name: '工作 #100 财务导出.md', mime: 'text/plain', size: 5 }],
      context: { selection: { sourceLabel: '#100', section: 'overview', excerpt: '财务导出进度' } } })
    selected(ask(follow, [mention, source]), 7)
    assert.deepEqual(ask(overview, [mention]), { kind: 'choices', titles: [title, other] })
    selected(ask(overview, [], { context: { ...mention.context, taskId: 7 }, attachments: mention.attachments }), 7)
  })
  await t.test('只匹配现行标题；同名与长标题只提供少量短选项', () => {
    db.exec('SAVEPOINT titles')
    const decision = db.prepare(`INSERT INTO board(taskId,kind,author,text,createdAt) VALUES(100,'decision','我','修改目标',?)`).run(times[0])
    db.prepare("INSERT INTO requirement_changes VALUES(?,'100:0','核对财务报表')").run(decision.lastInsertRowid)
    assert.equal(selected(ask('核对财务报表的进度', [source]), 100).goal, '核对财务报表')
    assert.equal(ask('财务导出进度').kind, 'choices')
    add(101, '核对财务报表')
    assert.deepEqual(ask('核对财务报表进度', [source]), { kind: 'choices', titles: ['核对财务报表', '核对财务报表'] })
    for (let id = 102; id < 112; id++) add(id, '长标题'.repeat(50) + id)
    const choices = ask(overview)
    assert.equal(choices.kind, 'choices')
    assert.ok(choices.titles.length <= 5 && choices.titles.every(s => s.length <= 32))
    db.exec('ROLLBACK TO titles; RELEASE titles')
  })
  await t.test('取消、归档、转交和转回后都不能沿旧来源换到另一项', () => {
    db.exec('SAVEPOINT former')
    for (const field of ['archivedAt', 'canceledAt']) {
      db.prepare(`UPDATE tasks SET ${field}=? WHERE id=100`).run(times[1])
      selected(ask(overview), 7)
      assert.deepEqual(ask(follow, [letter('财务导出进展如何')]), stale)
      assert.deepEqual(ask('工作 #100 的进度'), stale)
      db.exec(`UPDATE tasks SET ${field}=NULL WHERE id=100`)
    }
    transfer(7, 4, times[1])
    assert.deepEqual(ask(follow, [source]), stale)
    transfer(7, 1, times[2])
    assert.deepEqual(ask(follow, [source]), stale)
    selected(ask('工作 #7 进展如何', [source], { createdAt: times[3] }), 7)
    db.exec('ROLLBACK TO former; RELEASE former')
  })
  await t.test('父责任和指定子项分别核对归属、工作修订和交接；无交接时子项仍可读', () => {
    db.exec(`SAVEPOINT child;
      UPDATE tasks SET goal='核实汇总表' WHERE id=8;
      DROP TABLE IF EXISTS owner_answers;
      CREATE TABLE owner_answers(mailId INTEGER PRIMARY KEY, taskId INTEGER, transferId INTEGER, cycle INTEGER, focusJson TEXT)`)
    const question = '只问子任务 #8 的进展'
    const focus = { taskId: 8, cycle: 0, transferId: null }
    assert.deepEqual(selected(ask(question), 7).focus, focus)
    transfer(8, 4)
    const current = { ...focus, transferId: 4 }
    assert.deepEqual(selected(ask('只问子任务『核实汇总表』的进展如何？'), 7).focus, current)
    assert.deepEqual(selected(ask(question), 7).focus, current)
    assert.deepEqual(ask('只问子任务『不存在』的进展'), stale)
    assert.deepEqual(ask('子任务 #8 转交给成员1，然后告诉我进展'), none)
    db.prepare('INSERT INTO owner_answers VALUES(1,7,1,0,?)').run(JSON.stringify(current))
    assert.deepEqual(selected(ask(follow, [source]), 7).focus, current)
    for (const change of ['workRevision=17', 'projectId=NULL', 'parentTaskId=NULL', "archivedAt='x'", "canceledAt='x'"]) {
      db.exec(`SAVEPOINT move; UPDATE tasks SET ${change} WHERE id=8`)
      assert.deepEqual(ask(follow, [source]), stale, change)
      db.exec('ROLLBACK TO move; RELEASE move')
    }
    transfer(8, null)
    transfer(8, 4)
    assert.deepEqual(ask(follow, [source]), stale)
    db.exec('ROLLBACK TO child; RELEASE child')
  })
  await t.test('200 封分支只批量读取关联，核对最近一次选择的交接世代和工作修订', () => {
    db.exec(`DROP TABLE IF EXISTS owner_answers;
      CREATE TABLE owner_answers(mailId INTEGER PRIMARY KEY, taskId INTEGER, transferId INTEGER, cycle INTEGER);
      INSERT INTO owner_answers VALUES(1,100,3,0),(999,16,2,0)`)
    const branch = Array.from({ length: 200 }, (_, i) => letter('嗯', { id: 200 - i, replyTo: 199 - i || null }))
    let selects = 0
    db.setAuthorizer(action => {
      if (action === constants.SQLITE_SELECT) selects++
      return constants.SQLITE_OK
    })
    try {
      selected(ask(follow, branch), 100)
      assert.ok(selects < 20, `SELECT count ${selects}`)
    } finally { db.setAuthorizer(null) }
    db.exec('INSERT INTO owner_answers VALUES(197,7,1,0)')
    selected(ask(follow, branch), 7)
    db.exec('UPDATE tasks SET workRevision=17 WHERE id=7')
    assert.deepEqual(ask(overview, branch), stale)
    selected(ask('财务导出进度如何', branch), 100)
    assert.deepEqual(ask(follow, branch), stale)
    // owner_answers.cycle 保存选定时的工作修订。新选择不改写旧话题的绑定。
    db.exec('INSERT INTO owner_answers VALUES(198,7,1,17)')
    assert.equal(selected(ask(follow, branch), 7).cycle, 17)
    assert.deepEqual(ask(follow, branch.slice(3)), stale)
    transfer(7, null)
    transfer(7)
    assert.deepEqual(ask(follow, branch), stale)
  })
})
