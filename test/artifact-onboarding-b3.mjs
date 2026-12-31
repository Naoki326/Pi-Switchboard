import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { launch, prepare, waitRun } from './fixture.ts'
import { launch as baseline } from '../.scratch/base/test/fixture.ts'
import { artifactTools as old } from '../.scratch/base/src/artifacts/tools.ts'
import { artifactTools } from '../src/artifacts/tools.ts'
import { openWorkspace } from '../src/development.ts'
import { recordViews } from '../src/artifacts/catalog.ts'
import { packages, sample } from './artifact-catalog-fixture.ts'

const draft = { formatVersion: 1, title: '稿', assets: [], sections: [{ id: 's', title: '正文', blocks: [{ id: 'b', kind: 'text', text: '正文' }] }],
  projections: [{ schema: 'sample', schemaVersion: 1, anchors: [{ sectionId: 's' }], dataRef: { sectionId: 's', blockId: 'b' } }] }

test('B3 项目首次请求、按需帮助和固定树小包检查', { timeout: 100000 }, async t => {
  const rows = []
  const sides = []
  for (const [label, boot, api] of [['base', baseline, old], ['head', launch, artifactTools]]) {
    const app = await boot()
    t.after(app.close)
    packages(app.project, [sample('first')])
    const { agentId, projectId } = await prepare(app)
    const { id: taskId } = await app.request('/tasks', { projectId, goal: '检查工具名单' })
    const run = await app.request(`/tasks/${taskId}/runs`, { agentId, requestId: crypto.randomUUID() })
    await waitRun(app, run.id, r => r.status === 'succeeded')
    const first = JSON.parse(readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').split('\n')[0])
    const prompt = JSON.stringify({ messages: first.messages, tools: first.tools })
    assert.doesNotMatch(prompt, /模板=|雨停了|export function mount|artifact-views\/excerpt/)
    assert.equal(prompt.includes('check_artifact_view'), label === 'head')
    const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
    t.after(() => db.close())
    const id = crypto.randomUUID()
    const workspace = await openWorkspace(app.dir, id, app.project)
    t.after(() => workspace.close())
    db.prepare(`INSERT INTO runs(id,requestId,taskId,executor,agentId,startedAt,status,output,cwd,access)
      SELECT ?,?,taskId,executor,agentId,startedAt,'running','',cwd,access FROM runs WHERE id=?`).run(id, id, run.id)
    const tree = workspace.base
    db.prepare('INSERT INTO revisions VALUES(?,?)').run(id, JSON.stringify({ root: id, base: tree, tree, files: [], patch: '' }))
    await recordViews(db, app.dir, id, 'project')
    const create = () => api(db, app.dir, id, workspace)
    sides.push({ label, create, warm: create(), tree, prompt: Buffer.byteLength(prompt), tools: Buffer.byteLength(JSON.stringify(first.tools)) })
  }
  for (let round = 0; round < 5; round++) for (let i = 0; i < 20; i++) for (const mode of ['cold', 'warm']) {
    for (const { label, create, warm, tree, prompt, tools } of (round + i) % 2 ? sides : [...sides].reverse()) {
      const start = performance.now()
      const [help, , check] = mode === 'cold' ? create() : warm
      const text = (await help.execute('help', {})).content[0].text
      const helpMs = performance.now() - start
      assert.match(text, /"id":"first"/)
      const row = { label, mode, round, i, prompt, tools, helpBytes: Buffer.byteLength(text), helpMs }
      if (label === 'head') {
        const begin = performance.now()
        const result = JSON.parse((await check.execute('check', { draft, viewId: 'first' })).content[0].text)
        row.checkMs = performance.now() - begin
        assert.equal(result.tree, tree)
        assert.equal(result.matches[0].selected, 'first')
        assert.equal(result.matches[0].issue, undefined)
        assert.equal(result.structure, 'valid')
      }
      rows.push(row)
    }
  }
  assert.equal(rows.length, 400)
  writeFileSync('.scratch/onboarding.jsonl', rows.map(row => JSON.stringify(row)).join('\n') + '\n')
})
