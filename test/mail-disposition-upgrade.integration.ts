import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { calls, launch, prepare } from './fixture.ts'
import { reply } from './quote-journey.ts'
import { installDispositions } from '../src/mail-disposition.ts'

// mkdir -p .scratch/f97 && git archive f97f2b6 src web scripts test package.json | tar -x -C .scratch/f97
test('旧库升级中断和再次打开不重派旧交办，所选历史引用仍可读', { timeout: 45000 }, async t => {
  const old = await import(new URL('../.scratch/f97/test/fixture.ts', import.meta.url).href)
  const app: Awaited<ReturnType<typeof launch>> = await old.launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const question = '月付621元，其他内容不转发。'
  const original = await app.request('/mail', { requestId: 'other', question, agentId })
  const context = { references: [{ kind: 'message', part: 'question', mailId: original.id, start: 0, excerpt: '月付621元' }] }
  const card = await reply(app, (await app.request('/mail', { requestId: 'draft', question: '请比较离线方案', context, agentId })).id)
  assert.equal(card.handoff?.status, 'pending')
  await app.close()
  const before = calls(app.dir).length
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  try {
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='mail_dispositions'").get(), undefined)
    db.exec('BEGIN IMMEDIATE')
    installDispositions(db)
  } finally { db.close() }
  for (let i = 0; i < 2; i++) {
    const current = await launch(app.dir)
    try {
      const [letter] = await current.request('/mail')
      assert.deepEqual(letter.handoff, card.handoff)
      assert.deepEqual(letter.context, context)
      assert.equal(letter.dispositions, undefined)
      assert.deepEqual(await current.request('/tasks'), [])
      assert.equal(calls(app.dir).length, before)
      if (i) {
        await current.request(`/mail/${card.id}/handoff`, { agentId, revision: card.handoff!.revision, action: 'record' })
        const [task] = await current.request('/tasks')
        assert.equal(task.runs.length, 0)
      }
    } finally { await current.close() }
  }
})
