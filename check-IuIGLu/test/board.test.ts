import assert from 'node:assert/strict'
import test from 'node:test'
import { launch, prepare, waitRun, calls } from './fixture.ts'

test('黑板记录与委派分开，重发不重复，另一项工作的内容不进入调查', async t => {
  const app = await launch()
  t.after(app.close)
  const config = await prepare(app)
  for (const goal of ['启动问题', '库存问题']) await app.request('/tasks', { goal, ...config })
  const note = { kind: 'note', requestId: 'n', text: '还没排除缓存合并' }
  await Promise.all([1,2].map(() => app.request('/tasks/1/board', note)))
  await app.request('/tasks/2/board', { ...note, text: '其他组的讨论' })
  await app.request('/tasks/1/board', { kind: 'decision', text: '先检查 src/start.ts', requestId: 'd' })
  await assert.rejects(app.request('/tasks/1/board', { ...note, kind: 'question' }))
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const { tasks: [,task] } = await next.request('/desk')
  assert.equal(task.board.length, 2)
  assert.equal(task.board[0].author, '我')
  assert.equal(task.board[1].kind, 'decision')
  assert.equal(calls(app.dir).length, 0)
  const { id } = await next.request('/tasks/1/runs', { ...config, requestId: 'go' })
  await waitRun(next, id, r => r.status === 'succeeded')
  const [request] = calls(app.dir)
  assert.match(request.input, /还没排除缓存合并/)
  assert.match(request.input, /先检查 src\/start.ts/)
  assert.doesNotMatch(request.input, /其他组的讨论/)
})
