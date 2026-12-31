import assert from 'node:assert/strict'
import test from 'node:test'
import type { ArtifactDraft, Block } from '../src/artifacts/contract.ts'
import { summaryItems } from '../web/reader/summary.ts'
import type { Reading } from '../web/reader/useArtifact.ts'

const paragraph: Block = { id: 'p', kind: 'markdown', text: '# 初稿\n\n尚未通过，请勿发布。' }
const target = { sectionId: 's', blockId: 'p' }
function book(blocks: Block[] = [paragraph], summary?: ArtifactDraft['summary']): Reading {
  return { runId: 'this', title: '样本', kind: 'snapshot', sections: [{ id: 's', title: '开篇' }], assets: [],
    readSection: async id => ({ id, title: '开篇', blocks }), readHints: async () => ({ summary }), assetUrl: () => '', exportUrl: '' }
}

test('跨版、空白、悬空、越界或类型不符均回到本节原句', async () => {
  for (const bad of [{ ...target, runId: 'other' }, { sectionId: 'missing' }, { ...target, blockId: 'old' },
    { ...target, range: { kind: 'text' as const, startLine: 1, endLine: 4 } },
    { ...target, range: { kind: 'code' as const, startLine: 1, endLine: 2 } }]) {
    const [item] = await summaryItems(book(undefined, [{ text: ' ', target }, { text: '另一版', target: bad }]))
    assert.equal(item.source, '本地节选')
    assert.equal(item.text, '尚未通过，请勿发布。')
    assert.deepEqual(item.target.range, { kind: 'text', startLine: 3, endLine: 3 })
  }
})

test('逐块保留可定位的作者概括，补齐部分失效的内容', async () => {
  const items = await summaryItems(book([paragraph, { id: 'q', kind: 'text', text: '河面结冰。' }], [
    { text: '不能发布', target }, { text: '旧版', target: { sectionId: 's', blockId: 'gone' } },
  ]))
  assert.deepEqual(items.map(i => [i.source, i.text, i.target.blockId]), [['作者概括', '不能发布', 'p'], ['本地节选', '河面结冰。', 'q']])
})

test('没有明确结论也能读短文，否定和截断标记保留，拟稿、命令与错列表格不作节选', async () => {
  const items = await summaryItems(book(['下雨了。', '背景'.repeat(140) + '尚未验证。', '拟稿：\n\n> 已通过',
    '```sh\nnpm test\n```', '|甲|乙|\n|---|---|\n|缺列|', '|甲|乙|\n|---|---|\n|冰|雪|'].map((text, i) => ({ id: String(i), kind: 'markdown', text })), []))
  assert.equal(items[0].text, '下雨了。')
  assert.match(items[1].text, /….*尚未验证/)
  assert.ok(items.slice(2, 5).every(i => i.source === '结构索引'))
  assert.equal(items[5].text, '甲：冰 · 乙：雪')
})

test('正文以命令或原稿起头并不等于命令记录或旧版示例', async () => {
  const lines = ['命令行工具已经发布。', '原稿中的引用未经过核实。']
  const items = await summaryItems(book(lines.map((text, i) => ({ id: String(i), kind: 'markdown', text })), []))
  assert.deepEqual(items.map(i => i.text), lines)
})

test('源码、图片和丢失资源各自定位，不摘录源码', async () => {
  const reading = book([{ id: 'code', kind: 'code', text: 'npm test' },
    { id: 'pic', kind: 'media', name: '封面', assetId: 'a' }, { id: 'file', kind: 'file', name: '附件', assetId: 'b' }])
  reading.assets.push({ id: 'a', caption: '海面', relation: 'work', mediaType: 'image/png', digest: '0'.repeat(64), byteLength: 1 })
  const [code, image, missing] = await summaryItems(reading)
  assert.equal(code.text, '代码')
  assert.equal(image.text, '封面 · 海面')
  assert.deepEqual(image.target.range, { kind: 'asset', assetId: 'a' })
  assert.equal(missing.source, '资料缺口')
})

test('可选线索读取失败不阻塞，部分正文失效可回查', async () => {
  const reading = book()
  reading.readHints = async () => { throw Error() }
  assert.equal((await summaryItems(reading))[0].source, '本地节选')
  reading.readSection = async () => { throw Error() }
  assert.equal((await summaryItems(reading))[0].source, '资料缺口')
})
