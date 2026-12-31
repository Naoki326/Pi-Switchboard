import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { crewStore } from '../src/crews.ts'
import { taskTeam } from '../src/team.ts'

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE agents(id INTEGER PRIMARY KEY, name TEXT, role TEXT, provider TEXT, model TEXT);
    INSERT INTO agents(id,name) VALUES(1,'林深'),(2,'北辰'),(3,'青禾');
    CREATE TABLE projects(id INTEGER PRIMARY KEY);
    INSERT INTO projects VALUES(1),(2);
    CREATE TABLE tasks(id INTEGER PRIMARY KEY);
    INSERT INTO tasks VALUES(1),(2),(3);`)
  taskTeam(db)
  return { db, store: crewStore(db) }
}

const team = {
  name: '调研组', leadId: 2,
  members: [{ agentId: 1, duty: '核实来源' }, { agentId: 2, duty: '' }],
  habit: '先记录证据，再下结论',
}

test('新建团队保留成员顺序，更新必须匹配原版本，过期修改不能覆盖新版本', t => {
  const { db, store } = setup(t)
  assert.deepEqual(store.list(), [])
  const first = store.save(team)
  assert.deepEqual(first, { ...team, id: 1, revision: 1 })
  const second = store.save({ ...first, leadId: 1, habit: '' }, first.id)
  assert.deepEqual(second, { ...first, revision: 2, leadId: 1, habit: '' })
  assert.throws(() => store.save(team, first.id))
  assert.throws(() => store.save(first, first.id), { status: 409 })
  assert.throws(() => store.save({ ...team, revision: '2' }, first.id))
  assert.deepEqual(crewStore(db).list(), [second])
})

test('名称、职责和习惯允许达到上限，拒绝空名称、超长和非文本字段', t => {
  const { store } = setup(t)
  const name = '甲'.repeat(60)
  const duty = '乙'.repeat(200)
  const habit = '丙'.repeat(2000)
  const input = { name, leadId: 1, members: [{ agentId: 1, duty }], habit }
  const saved = store.save(input)
  assert.deepEqual(saved, { ...input, id: saved.id, revision: 1 })
  for (const change of [
    { name: '  ' }, { name: name + '甲' }, { habit: habit + '丙' }, { habit: null },
    { members: [{ agentId: 1, duty: duty + '乙' }] }, { members: [{ agentId: 1, duty: 42 }] },
  ]) assert.throws(() => store.save({ ...input, ...change }))
  assert.deepEqual(store.list(), [saved])
})

test('名单必须包含负责人，每位成员只能出现一次且仍在职', t => {
  const { db, store } = setup(t)
  db.exec("UPDATE agents SET deletedAt='今天' WHERE id=3")
  for (const input of [
    null, {}, { ...team, members: [] }, { ...team, leadId: 3 }, { ...team, leadId: '2' },
    ...[1, 3, 99, '1', 1.5].map(agentId => ({ ...team, members: [...team.members, { agentId, duty: '' }] })),
  ]) assert.throws(() => store.save(input))
  assert.deepEqual(store.list(), [])
})

test('项目各自设置、更换和清除默认团队，错误选择不改变默认值', t => {
  const { db, store } = setup(t)
  const a = store.save(team)
  const b = store.save({ ...team, name: '复核组' })
  assert.equal(store.defaultFor(1), null)
  store.setDefault(1, a.id)
  store.setDefault(2, a.id)
  store.setDefault(1, b.id)
  for (const id of [undefined, 99, String(a.id)]) assert.throws(() => store.setDefault(1, id))
  assert.throws(() => store.setDefault(99, a.id))
  assert.equal(crewStore(db).defaultFor(1), b.id)
  store.setDefault(1, null)
  assert.equal(store.defaultFor(1), null)
  assert.equal(store.defaultFor(2), a.id)
})

test('建档核对团队版本和指定成员，不指定成员也可选组，快照随外层事务回滚', t => {
  const { db, store } = setup(t)
  const first = store.save(team)
  const current = store.save({ ...first, name: '新版' }, first.id)
  db.exec('BEGIN IMMEDIATE')
  assert.throws(() => store.capture(1, first.id, first.revision, 1), { status: 409 })
  assert.throws(() => store.capture(1, first.id, undefined, 1))
  assert.throws(() => store.capture(1, 99, current.revision, 1))
  for (const id of [3, '1', 0]) assert.throws(() => store.capture(1, current.id, current.revision, id))
  assert.equal(store.read(1), undefined)
  store.capture(1, current.id, current.revision, null)
  store.capture(2, current.id, current.revision, undefined)
  assert.deepEqual(store.read(1), current)
  assert.deepEqual(store.read(2), current)
  db.exec('ROLLBACK')
  assert.equal(store.read(1), undefined)
  assert.equal(store.read(2), undefined)
})

test('团队修改或成员停用不改变原工作，子任务继承当时的完整快照，未选组则不继承', t => {
  const { db, store } = setup(t)
  const first = store.save(team)
  store.capture(1, first.id, first.revision, 1)
  const next = store.save({ ...first, name: '新组', leadId: 1, habit: '', members: [...team.members].reverse() }, first.id)
  db.exec("UPDATE agents SET deletedAt='今天' WHERE id=2")
  assert.throws(() => store.capture(2, next.id, next.revision, 1))
  store.inherit(2, 3)
  assert.equal(store.read(3), undefined)
  store.inherit(1, 2)
  const reopened = crewStore(db)
  assert.deepEqual(reopened.read(1), first)
  assert.deepEqual(reopened.read(2), first)
  assert.deepEqual(reopened.list(), [next])
})
