import assert from 'node:assert/strict'
import test from 'node:test'
import { validateTree } from '../web/views/nodes.ts'

const text = { kind: 'text', key: 't', text: '<script>throw 1</script>' }
const image = { kind: 'image', key: 'i', alt: '参考', assetId: 'local' }

test('only declared nodes and opaque assets are accepted, including nested children', () => {
  const tree = { kind: 'list', key: 'items', children: [text, image] }
  assert.deepEqual(validateTree(tree, ['local']), tree)
  for (const invalid of [null, [], { ...text, kind: 'script' }, { ...text, style: {} }, { ...text, html: '' },
    { ...text, onClick: 'open()' }, { ...image, src: 'https://invalid' }, image,
    { ...tree, children: [text, { ...tree, key: 'inner', children: [text] }] },
    { kind: 'range', key: 'r', label: '时间', min: 1, max: 3, value: Infinity },
    { kind: 'code', key: 'c', startLine: 21, text: 'a\nb', line: 23 },
    { kind: 'table', key: 't', columns: ['列'], rows: [['a', 'b']] },
  ]) assert.throws(() => validateTree(invalid), TypeError)
  for (const assetId of ['https://invalid', '../a', 'data:text/html,1', 'javascript:alert(1)']) {
    assert.throws(() => validateTree({ ...image, assetId }, [assetId]), TypeError)
  }
})

test('limits depth, cell count and UTF-8 bytes without truncating long source', () => {
  let root: unknown = text
  for (let i = 1; i <= 32; i++) root = { kind: 'stack', key: String(i), children: [root] }
  assert.throws(() => validateTree(root), TypeError)
  assert.throws(() => validateTree({ kind: 'table', key: 'a', columns: ['x'], rows: Array(3000).fill(['']) }), TypeError)
  const code = { kind: 'code', key: 'c', text: '字'.repeat(50000), startLine: 7, line: 7 }
  assert.deepEqual(validateTree(code), code)
  assert.throws(() => validateTree({ ...code, text: code.text.repeat(2) }), RangeError)
})
