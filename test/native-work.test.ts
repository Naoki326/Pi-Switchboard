import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { calls, launch, prepare, sessionFile, waitRun } from './fixture.ts'

const dispatch = { agentId: 1, requestId: 'one-work' }
const path = '/tasks/1/runs'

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
  assert.deepEqual(branch.filter(e => e.message?.role === 'user').map(e => e.message.content[0].text), [wire[0].input])
  const answer = branch.findLast(e => e.message?.role === 'assistant').message.content[0].text
  assert.match(answer, /submit_delivery/)
  assert.equal(db.prepare('SELECT output FROM runs WHERE id=?').get(id)?.output, answer)
  assert.equal(db.prepare('SELECT count(*) AS n FROM deliveries WHERE id=?').get(id)?.n, 1)
})
