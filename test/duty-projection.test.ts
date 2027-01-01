import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { Context } from '@earendil-works/pi-ai'
import { dutyProjection } from '../src/duty-context.ts'
import { launch } from './fixture.ts'
import { seedOwner } from './owner-fixture.ts'

test('原生请求按当轮任期投影职责，不改原始消息或沿用失效职责', { timeout: 15000 }, async t => {
  const app = await launch()
  t.after(app.close)
  seedOwner(app.dir, 'empty')
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const project = dutyProjection(db, 'work', { taskId: 7, agentId: 1, transferId: 1, cycle: 0 })
  const messages: Context['messages'] = [
    { role: 'system', content: '限制不变', sections: { team: '原有规则' }, timestamp: 0 },
    { role: 'user', content: '/skill:原话', timestamp: 1 },
  ]
  const original = structuredClone(messages)
  const [system, user] = project(messages)
  assert.ok(system.role === 'system')
  assert.match(system.sections?.['switchboard.owner'] ?? '', /现状优先于旧摘要/)
  assert.equal(system.sections?.team, '原有规则')
  assert.deepEqual(user, original[1])
  assert.deepEqual(messages, original)
  db.exec('UPDATE tasks SET workRevision=workRevision+1 WHERE id=7')
  assert.deepEqual(project(messages), original)
})
