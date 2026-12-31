import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { launch, prepare, waitRun } from './fixture.ts'
import { packages, sample } from './artifact-catalog-fixture.ts'
import { openWorkspace } from '../src/development.ts'
import * as candidate from '../src/artifacts/tools.ts'
import * as base from '../.scratch/pre/src/artifacts/tools.ts'

const draft = { formatVersion: 1, title: '稿', assets: [], sections: [{ id: 's', title: '正文', blocks: [{ id: 'b', kind: 'text', text: '正文' }] }] }
test('B3 两包帮助和内联稿校验', { timeout: 100000 }, async t => {
  let measured = false
  const rows = []
  const app = await launch(undefined, { beforeReply: async () => {
    if (measured) return
    measured = true
    const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
    db.exec('PRAGMA busy_timeout=5000')
    const { id } = db.prepare("SELECT id FROM runs WHERE status='running'").get()
    const workspace = await openWorkspace(app.dir, crypto.randomUUID(), app.project)
    try {
      const sides = [base, candidate].map(api => ({ api, warm: api.artifactTools(db, app.dir, id, workspace) }))
      for (let round = 1; round <= 5; round++) for (let i = 0; i < 20; i++) {
        for (const cold of [true, false]) for (const { api, warm } of sides) {
          const start = performance.now()
          const [help, prepare] = cold ? api.artifactTools(db, app.dir, id, workspace) : warm
          const text = (await help.execute('help', {})).content[0].text
          const mid = performance.now()
          const receipt = (await prepare.execute('prepare', { draft })).content[0].text
          const end = performance.now()
          assert.ok(text.includes(api.artifactInstructions))
          for (const name of ['first', 'second']) assert.equal(text.includes(`"id":"${name}"`), api === candidate)
          const { digest } = db.prepare('SELECT digest FROM artifact_drafts WHERE runId=?').get(id)
          assert.ok(digest && receipt.includes(digest))
          rows.push({ round, cold, side: api === candidate ? 'candidate' : 'base', prompt: Buffer.byteLength(api.artifactInstructions), bytes: Buffer.byteLength(text), help: mid - start, prepare: end - mid })
        }
      }
    } finally { db.close(); await workspace.close() }
  } })
  t.after(app.close)
  const { agentId, projectId } = await prepare(app)
  packages(app.project, [sample('first'), sample('second')])
  const task = await app.request('/tasks', { goal: '目录隔离回环', projectId })
  const run = await app.request(`/tasks/${task.id}/runs`, { agentId, requestId: crypto.randomUUID() })
  await waitRun(app, run.id, r => r.status === 'succeeded', 90000)
  assert.equal(rows.length, 400)
  writeFileSync('.scratch/help.jsonl', rows.map(row => JSON.stringify(row)).join('\n') + '\n')
})
