import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { launch, prepare, waitRun } from './fixture.ts'

for (const mode of ['current', 'revoke', 'stop']) {
  test(`开发检查点保存前重新核对快照等待期间的失效与停止：${mode}`, { skip: process.platform !== 'darwin', timeout: 20000 }, async t => {
    const app = await launch(undefined, { preload: new URL('./checkpoint-probe.mjs', import.meta.url) })
    t.after(async () => {
      await app.close()
      rmSync(app.dir, { recursive: true, force: true })
      rmSync(app.dir + '-samples', { recursive: true, force: true })
    })
    const { projectId, agentId } = await prepare(app)
    const task = await app.request('/tasks', { projectId, goal: '核对报价' })
    const { id } = await app.request(`/tasks/${task.id}/runs`, { agentId, requestId: mode })
    if (mode === 'stop') {
      await waitRun(app, id, () => existsSync(join(app.dir, id + '.waiting')), 10000)
      assert.equal((await app.request(`/runs/${id}/stop`, {})).requested, true)
    }
    await waitRun(app, id, run => run.status !== 'running', 12000)
    const record = JSON.parse(readFileSync(join(app.dir, id + '.checkpoint'), 'utf8'))
    assert.ok(record.before && record.candidate && record.before !== record.candidate)
    assert.equal(record.aborted, mode === 'stop')
    assert.equal(record.saved, mode === 'current' ? record.candidate : record.before)
    assert.equal(record.error, mode === 'stop' ? 'AbortError' : mode === 'revoke' ? 'Error' : undefined)
  })
}
