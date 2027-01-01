import assert from 'node:assert/strict'
import test from 'node:test'
import type { Task } from '../src/model.ts'
import { seed } from './artifact-fixture.ts'
import { calls, launch } from './fixture.ts'

test('验收自己的指定报告不能越过另一项选样、验收或指定来源步骤，交接后不派发旧命令', async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const { request } = app
  const { id: target } = await request('/tasks/1/children', { goal: '按报告制作', ownerAgentId: 1 })
  const { id: source } = await request('/tasks/1/children', { goal: '独立样稿' })
  const task = async (id: number) => (await request('/tasks') as Task[]).find(item => item.id === id)!
  const arrange = (input: object) => request('/tasks/1/dependencies', { requestId: crypto.randomUUID(), target,
    step: '制作', action: '按原约定制作', inputs: [input] })
  const accept = () => request('/tasks/1/accept', { runId: 'report' })
  const agreed = { source: 1, kind: 'acceptance', runId: 'report' }
  await arrange(agreed)
  for (const input of [{ source, kind: 'selection' }, { source, kind: 'acceptance' }, { ...agreed, sourceStep: '另一步' }]) {
    const other = await arrange(input)
    await assert.rejects(accept(), /接续/)
    assert.equal((await task(1)).acceptances.length, 0)
    assert.equal((await task(target)).runs.length, 0)
    await request('/tasks/1/dependencies', { op: 'withdraw', planId: other.id })
  }
  await request(`/tasks/${target}/team`, { ownerAgentId: null, revision: (await task(target)).teamChanges.at(-1)!.id, participantIds: [] })
  await accept()
  assert.equal((await task(1)).acceptedRunId, 'report')
  assert.equal((await task(target)).runs.length, 0)
  assert.deepEqual(calls(app.dir), [])
})
