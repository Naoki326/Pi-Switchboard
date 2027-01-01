import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { calls, launch, prepare, sessionFile, waitRun } from './fixture.ts'

const dispatch = { agentId: 1, requestId: 'one-work' }
const path = '/tasks/1/runs'

test('工作仅按需读取单文件，成员停用 load_skill 后不再提供工具或正文', { timeout: 25000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const { revision } = await app.request('/capabilities')
  await app.request('/capabilities', { section: 'skills', action: 'add', revision, enabled: true,
    markdown: '---\nname: verify\ndescription: 核对订单\n---\n逐单核对税号' })
  const run = async () => {
    const task = await app.request('/tasks', { goal: '调用技能测试' })
    const { id } = await app.request(`/tasks/${task.id}/runs`, { agentId, requestId: crypto.randomUUID() })
    return waitRun(app, id, run => run.status === 'succeeded')
  }
  assert.match((await run()).output, /逐单核对税号/)
  const profile = `/agents/${agentId}/profile`
  await app.request(profile, { ...await app.request(profile), base: { flags: { 'tools:load_skill': false } } })
  assert.equal((await run()).output, '未加载技能')
  const wire = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n')
  assert.equal(wire.length, 3)
  assert.doesNotMatch(wire[0], /逐单核对税号/)
  assert.match(JSON.parse(wire[1]).messages.at(-1).content, /逐单核对税号/)
  assert.doesNotMatch(wire[2], /load_skill|逐单核对税号/)
})

test('工作关闭 read 时不会自动读取项目材料，也不暴露项目视图工具', { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId } = await prepare(app)
  writeFileSync(join(app.project, 'GLOSSARY.md'), '项目私有词条 ZX-902')
  await app.request('/tasks', { projectId, goal: '检查工具名单' })
  const { revision } = await app.request('/capabilities')
  await app.request('/capabilities', { revision, section: 'tools', name: 'read', enabled: false })
  const { id } = await app.request(path, dispatch)
  await waitRun(app, id, run => run.status === 'succeeded')
  const { output, events } = await app.request(`/runs/${id}/report`)
  assert.match(output, /\bls\b/)
  assert.doesNotMatch(output, /\bread\b|check_artifact_view/)
  assert.doesNotMatch(JSON.stringify([calls(app.dir), events]), /ZX-902/)
})

test('工作已投递时宿主退出，重开后可核对当次原话，不冒认会话已收回', { timeout: 30000 }, async t => {
  const app = await launch(undefined, { beforeReply: () => new Promise(() => {}) })
  t.after(app.close)
  await prepare(app)
  await app.request('/tasks', { goal: '核对报价单 JX-7209' })
  const { id } = await app.request(path, dispatch)
  const running = await waitRun(app, id, () => calls(app.dir).length === 1)
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const lost = await waitRun(next, id, run => run.status === 'interrupted')
  assert.equal(lost.promptDeliveryState, 'received')
  assert.equal((await next.request(path, dispatch)).id, id)
  const wire = calls(app.dir)
  assert.equal(wire.length, 1)
  assert.match(wire[0].input, /JX-7209/)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const proof = db.prepare('SELECT * FROM run_input_receipts WHERE runId=?').get(id)
  assert.equal(proof?.sessionId, running.sessionId)
  assert.ok(proof?.markerId && proof.messageId && proof.messageId !== proof.markerId)
  assert.equal(proof.hash, createHash('sha256').update(wire[0].input).digest('hex'))
  assert.equal(db.prepare('SELECT sessionLeaf FROM runs WHERE id=?').get(id)?.sessionLeaf, null)
  assert.equal(db.prepare("SELECT receipt FROM session_handoffs WHERE kind='run' AND owner=?").get(id)?.receipt, null)
  assert.equal(db.prepare('SELECT count(*) AS n FROM deliveries WHERE id=?').get(id)?.n, 0)
})

test('工作原话只投一次，提交工具结果、原生叶与回环账本一致', { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单。引用 /skill:原话 不展开' })
  const { id } = await app.request(path, dispatch)
  const run = await waitRun(app, id, run => run.status === 'succeeded')
  assert.equal((await app.request(path, dispatch)).id, id)
  assert.equal(run.promptDeliveryState, 'received')
  const wire = calls(app.dir)
  assert.equal(wire.length, 1)
  assert.match(wire[0].input, /引用 \/skill:原话 不展开/)
  const requests = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(requests.length, 2)
  assert.match(requests[1].messages.at(-1).content, /已记录本次提交/)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const attempts = db.prepare("SELECT state,status FROM outbound_attempts WHERE kind='run' AND owner=?").all(id)
  assert.deepEqual(attempts.map(a => [a.state, a.status]), [['finished', 200], ['finished', 200]])
  const [, ...branch] = readFileSync(sessionFile(app.dir, run.sessionId!), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const leaf = branch.at(-1)
  assert.equal(leaf.customType, 'switchboard.run')
  assert.equal(leaf.data, id)
  assert.equal(db.prepare('SELECT sessionLeaf FROM runs WHERE id=?').get(id)?.sessionLeaf, leaf.id)
  const receipt = db.prepare("SELECT receipt FROM session_handoffs WHERE kind='run' AND owner=? AND sessionId=?").get(id, run.sessionId!)
  assert.equal(receipt?.receipt, createHash('sha256').update(JSON.stringify(branch)).digest('hex'))
  const proof = db.prepare('SELECT * FROM run_input_receipts WHERE runId=?').get(id)!
  const marker = branch.find(e => e.id === proof.markerId)
  assert.equal(marker.customType, 'switchboard.attempt')
  assert.equal(marker.data.id, id)
  assert.equal(marker.data.hash, proof.hash)
  assert.deepEqual(branch.filter(e => e.message?.role === 'user').map(e => [e.id, e.message.content[0].text]),
    [[proof.messageId, wire[0].input]])
  const answer = branch.findLast(e => e.message?.role === 'assistant').message.content[0].text
  assert.match(answer, /submit_delivery/)
  assert.equal(db.prepare('SELECT output FROM runs WHERE id=?').get(id)?.output, answer)
  assert.equal(db.prepare('SELECT count(*) AS n FROM deliveries WHERE id=?').get(id)?.n, 1)
})
