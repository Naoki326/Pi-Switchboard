import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { revisionFor } from '../src/versions.ts'
import { launch, prepare, waitRun } from './fixture.ts'

test('空项目只从按需帮助取模板，修正入口和适配范围后交回可读作品', { timeout: 60000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const project = app.dir + '-empty'
  mkdirSync(project)
  const { agentId, projectId } = await prepare(app, project)
  const task = await app.request('/tasks', { projectId, goal: '新项目视图演练' })
  const { id } = await app.request(`/tasks/${task.id}/runs`, { agentId, requestId: crypto.randomUUID() })
  const run = await waitRun(app, id, r => r.status === 'succeeded', 45000)
  const first = JSON.parse(readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').split('\n')[0])
  assert.doesNotMatch(JSON.stringify(first), /模板=|雨停了|export function mount|artifact-views\/excerpt/)
  assert.match(JSON.stringify(first.tools), /check_artifact_view/)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const events = db.prepare('SELECT tool,path,failed,result FROM activity WHERE runId=? ORDER BY id').all(id)
  const help = events.filter(e => e.tool === 'artifact_help')
  assert.equal(help.length, 2, run.output)
  assert.doesNotMatch(String(help[0].result), /模板=/)
  assert.match(String(help[1].result), /模板=/)
  const checks = events.filter(e => e.tool === 'check_artifact_view')
  assert.deepEqual(checks.map(c => c.failed), [1, 0, 0], run.output)
  assert.match(String(checks[0].result), /digest/)
  const mismatch = JSON.parse(String(checks[1].result)).matches[0]
  assert.equal(mismatch.selected, null)
  assert.match(mismatch.issue, /accepts/)
  const ok = JSON.parse(String(checks[2].result))
  assert.equal(ok.structure, 'valid')
  assert.equal(ok.matches[0].selected, 'excerpt')
  assert.equal(ok.tree, run.revision)
  assert.match(ok.preview, /未运行/)
  assert.deepEqual(revisionFor(db, id, task.id)?.files, ['excerpt/main.js', 'excerpt/manifest.json', 'excerpt/sample.json', 'index.json'].map(p => 'artifact-views/' + p))
  assert.equal(db.prepare("SELECT count(*) n FROM run_actions WHERE runId=? AND label='check_artifact_view'").get(id)!.n, 0)
  const path = `/runs/${id}/artifact`
  assert.equal((await app.request(path + '/sections/opening')).blocks[0].text, '雨停了。')
  assert.equal((await app.request(path + '/views')).views[0].source, 'preview')
  assert.deepEqual(readdirSync(project), [])
})
