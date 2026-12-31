import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { contextFor, covered, eventQueue } from '../web/views/projection.ts'
import { primaryAnchor, startSession, transition } from '../web/reader/session.ts'
import type { Reading } from '../web/reader/useArtifact.ts'
import type { ViewEvent } from '../web/views/protocol.ts'

const anchor = { sectionId: 's', blockId: 'source', range: { kind: 'code' as const, startLine: 2, endLine: 3 } }
test('投影只暴露覆盖行和声明数据，拒绝越界和缺失资源', async () => {
  const reading: Reading = {
    runId: 'v', title: 'test', kind: 'snapshot', sections: [], assets: [], exportUrl: '', assetUrl: () => '',
    readHints: async () => ({}), readSection: async id => ({ id, title: '稿', blocks: [
      { id: 'data', kind: 'text', text: '[1,2]' }, { id: 'source', kind: 'code', text: 'hidden\nx\ny\nhidden' },
    ] }),
  }
  const spec = { schema: 's', schemaVersion: 1, anchors: [anchor], dataRef: { sectionId: 's', blockId: 'data' } }
  const signal = new AbortController().signal
  const result = await contextFor(reading, spec, signal)
  assert.deepEqual(result.projection, [1, 2])
  assert.deepEqual(result.sections[0].blocks, [{ id: 'source', text: 'x\ny' }])
  assert.equal(covered([anchor], anchor), anchor)
  assert.equal(covered([anchor], { ...anchor, range: { ...anchor.range, startLine: 1 } }), undefined)
  assert.equal(covered([], anchor), undefined)
  await assert.rejects(contextFor(reading, { ...spec, dataRef: { assetId: 'unknown' } }, signal), /limit/)
  reading.assets.push({ id: 'big', mediaType: 'application/json', digest: '', caption: '', relation: 'work', byteLength: 2097153 })
  await assert.rejects(contextFor(reading, { ...spec, dataRef: { assetId: 'big' } }, signal), /limit/)
})

test('忙时按键合并末值，限速，卸载后不再提交', async () => {
  const events: ViewEvent[] = []
  const queue = eventQueue(event => { events.push(event); return true })
  queue.push({ type: 'select', key: 'first' })
  queue.ready()
  for (let i = 0; i <= 100; i++) {
    queue.push({ type: 'input', key: 'slider', value: i })
    queue.push({ type: 'resize', width: i, height: i })
    queue.push({ type: 'viewport', start: i, end: i + 1 })
  }
  assert.equal(events.length, 1)
  for (let i = 0; i < 3; i++) { queue.ready(); await delay(55) }
  assert.deepEqual(events.slice(1), [{ type: 'input', key: 'slider', value: 100 },
    { type: 'resize', width: 100, height: 100 }, { type: 'viewport', start: 100, end: 101 }])
  queue.push({ type: 'select', key: 'late' })
  queue.close(); queue.close(); queue.ready()
  assert.equal(events.length, 4)
})

test('副窗联动目标不替代主窗选段，主窗只在覆盖该选段时附上锚点', () => {
  const pair = transition(startSession('v'), { type: 'compare', runId: 'v' })
  const chosen = { ...anchor, runId: 'v' }
  const selected = transition(pair, { type: 'select', slot: 0, anchor: chosen })
  const linked = transition(selected, { type: 'select', slot: 1, anchor: { sectionId: 'other', runId: 'v' } })
  const open = transition(linked, { type: 'view', slot: 0, view: 'project' })
  assert.equal(primaryAnchor(open), undefined)
  const coverage = { type: 'coverage', slot: 0, runId: 'v' } as const
  const other = transition(open, { ...coverage, anchors: [{ sectionId: 'other' }] })
  assert.equal(primaryAnchor(other), undefined)
  assert.equal(primaryAnchor(transition(other, { type: 'view', slot: 0, view: 'body' })), chosen)
  assert.equal(primaryAnchor(transition(open, { ...coverage, anchors: [anchor] })), chosen)
})

test('同版副窗故障只回退该窗，迟到的回退不影响下一版', () => {
  const pair = transition(startSession('v'), { type: 'compare', runId: 'v' })
  const open = transition(pair, { type: 'view', slot: 1, view: 'project' })
  const selected = transition(open, { type: 'select', slot: 1, anchor: { ...anchor, runId: 'v' } })
  const fallback = { type: 'fallback' as const, slot: 1 as const, runId: 'v' }
  const body = transition(selected, fallback)
  assert.equal(body.side?.view, 'body')
  assert.equal(body.main, selected.main)
  assert.equal(body.selection, selected.selection)
  assert.equal(transition(body, fallback), body)
  const other = transition(selected, { type: 'compare', runId: 'other' })
  assert.equal(transition(other, fallback), other)
})
