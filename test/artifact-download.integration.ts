import assert from 'node:assert/strict'
import test from 'node:test'
import { baseline } from './artifact-baseline.ts'

test('通过交付接口下载两次修订，只提供相应原件', { timeout: 20000 }, async t => {
  const app = await baseline()
  t.after(app.close)
  const rows = app.rows.filter(row => row.taskId === 8)
  assert.equal(rows.length, 2)
  for (const row of rows) {
    const path = app.url + '/api/runs/' + row.id + '/artifact/export'
    const invalid = await fetch(path + '?taskId=1',{ signal: AbortSignal.timeout(5000) })
    assert.equal(invalid.status,404)
    const res = await fetch(path + '?taskId=8',{ signal: AbortSignal.timeout(5000) })
    assert.equal(res.status,200)
    assert.match(res.headers.get('content-disposition')!, /^attachment; filename="artifact-[\da-f]{12}\.html"$/)
    const html = await res.text()
    assert.ok(html.includes(Buffer.from(row.output).toString('base64')))
    assert.ok(!html.includes(Buffer.from(rows.find(other => other !== row)!.output).toString('base64')))
    assert.doesNotMatch(html,/<script/i)
  }
})
