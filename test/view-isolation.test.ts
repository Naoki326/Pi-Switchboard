import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bounded, contextData, eventData, reply } from '../web/views/protocol.ts'

const target = { sectionId: 'one', blockId: 'line', range: { kind: 'code' as const, startLine: 2, endLine: 4 } }
const result = { tree: { text: 'ok' }, selection: target }
const message = { id: 'x', api: 1, n: 1, type: 'result', data: JSON.stringify(result) }

test('only the pending instance, API, direction and sequence can answer', () => {
  const ready = { id: 'x', api: 1, n: 0, type: 'ready' }
  assert.equal(reply(ready, 'x', 0, [], false), 'ready')
  for (const change of [{ id: 'y' }, { api: 2 }, { n: 1 }, { type: 'connect' }, { data: 'extra' }]) {
    assert.throws(() => reply({ ...ready, ...change }, 'x', 0, [], false), /protocol/)
  }
  for (const change of [{ n: 0 }, { n: 2 }, { type: 'update' }, { id: 'y' }, { api: 2 }, { data: '{}' }]) {
    assert.throws(() => reply({ ...message, ...change }, 'x', 1, [target], true), /protocol/)
  }
})

test('only a bound VM timeout is reported, never guest error text', () => {
  const error = { id: 'x', api: 1, n: 1, type: 'error', data: 'timeout' }
  assert.throws(() => reply(error, 'x', 1, [], false), /^Error: timeout$/)
  assert.throws(() => reply(error, 'x', 2, [], false), /protocol/)
  assert.throws(() => reply({ ...error, data: 'private text' }, 'x', 1, [], false), /^Error: compute$/)
})

test('only a user event may select an exact covered target, never a different version or range', () => {
  assert.deepEqual(reply(message, 'x', 1, [target], true), result)
  assert.throws(() => reply(message, 'x', 1, [target], false), /selection/)
  for (const change of [{ sectionId: 'other' }, { runId: 'x' }, { range: { ...target.range, endLine: 5 } }]) {
    const data = JSON.stringify({ ...result, selection: { ...target, ...change } })
    assert.throws(() => reply({ ...message, data }, 'x', 1, [target], true), /selection/)
  }
})

test('context and events omit host fields, UTF-8 and depth limits reject rather than truncate', () => {
  const context = { title: 'one', version: 'v', sections: [], projection: {}, assetIds: [] }
  const extra = { ...context, credentials: 'secret' }
  assert.deepEqual(contextData(extra), context)
  const focus = { type: 'focus' as const, target, taskId: 5 }
  assert.deepEqual(eventData(focus, [target]), { type: 'focus', target })
  assert.throws(() => eventData(focus, []), /selection/)
  assert.equal(bounded('字', 3), '字')
  assert.throws(() => bounded('字', 2), /limit/)
  for (const tree of ['字'.repeat(90000), Array.from({ length: 33 }).reduce(v => [v], {} as unknown)]) {
    assert.throws(() => reply({ ...message, data: JSON.stringify({ tree }) }, 'x', 1, [], false), /limit/)
  }
})
