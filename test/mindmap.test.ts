import assert from 'node:assert/strict'
import test from 'node:test'
import { branchAt, branches, embeddedMap, jsonMap, layout, readingMap } from '../web/mindmap.ts'
import { legacyArtifact } from '../src/artifacts/legacy.ts'
import type { Reading } from '../web/reader/useArtifact.ts'

function sample(output: string): Reading {
  const draft = legacyArtifact('run', output, '作品')!
  return { ...draft, runId: 'run', kind: 'legacy', exportUrl: '', assetUrl: () => '',
    readHints: async () => draft, readSection: async id => draft.sections.find(s => s.id === id)! }
}

test('独立和围栏导图保留节点原始属性，环引用不参与布局，失效引用不猜测', async () => {
  const data = JSON.stringify({ name: '图', id: 'a', ref: ['b', 'lost'], children: [
    { name: '叶', id: 'b', ref: ['a'], source: '出处', change: '更正' },
  ] })
  for (const source of [data, '```mindmap\n' + data + '\n```', '# 说明\n\n```mindmap\n' + data + '\n```']) {
    const { byId } = branches(await readingMap(sample(source)))
    assert.deepEqual(byId.get('a')?.topic.ref, ['b', 'lost'])
    assert.equal(byId.get('b')?.topic.source, '出处')
    assert.equal(byId.get('b')?.topic.change, '更正')
    assert.equal(byId.get('lost'), undefined)
  }
})

test('无 DOM 的列表、表格、无标题短文和 JSON 保留版内目标', async () => {
  const { all } = branches(await readingMap(sample('- 输入\n\n|编号|列|\n|---|---|\n|行甲|乙|')))
  assert.equal(all.find(n => n.topic.name === '输入')?.topic.target?.range?.kind, 'text')
  const row = all.find(n => n.topic.name === '行甲')!.topic
  assert.match(row.note!, /列：乙/)
  assert.deepEqual(row.target?.range, { kind: 'text', startLine: 5, endLine: 5 })
  assert.equal((await readingMap(sample('短文'))).children[0].name, '短文')
  const json = sample('{"外层":{"内层":42}}')
  json.sections = json.sections.slice(0, -1)
  json.fields = true
  assert.equal(branchAt(branches(await readingMap(json)).all, { sectionId: json.sections[2].id })!.topic.value, '42')
})

test('未装载的深层区块由目录定位，原生 ID 与区块 ID 分开', async () => {
  const reading = sample('短文')
  reading.kind = 'snapshot'
  reading.sections = Array.from({ length: 120 }, (_, i) => ({ id: `${i}`, title: `段${i}`, parentId: i ? `${i - 1}` : undefined }))
  const target = { sectionId: '119' }
  assert.equal(branchAt(branches(await readingMap(reading)).all, target)?.topic.name, '段119')
  reading.readHints = async () => ({ map: { name: '摘要', id: '119', children: [{ name: '节点', target, ref: '119', children: [] }] } })
  const { all, byId } = branches(await readingMap(reading))
  assert.equal(branchAt(all, target)?.topic.name, '节点')
  assert.equal(byId.get('119')?.topic.name, '摘要')
})

test('脑图沿用节点 ID、前向引用和数值，重名标题不合并，重复 ID 不猜测目标', () => {
  const root = jsonMap(JSON.stringify({ name: '复核', children: [
    { name: '输入', id: 'a', ref: ['b'], value: 0 }, { name: '输入', id: 'b', value: false },
    { name: '其他', id: 'c' }, { name: '重复', id: 'c' },
  ] }), '原文')!
  const { byId } = branches(root)
  assert.equal(byId.get('a')!.topic.value, '0')
  assert.equal(byId.get(byId.get('a')!.topic.ref![0])!.topic.value, 'false')
  assert.equal(byId.get('c'), null)
  assert.equal(jsonMap('非 JSON', '标题'), undefined)
  assert.equal(jsonMap('{"members":[{"name":"林悦","role":"产品"}]}', '组队')!.children[0].children[0].name, '林悦')
})

test('完整交付的脑图和 JSON 直接展示，混排或无效围栏不取代报告正文', () => {
  const input = '\x60\x60\x60mindmap\n{"name":"核验","children":[{"name":"结果"}]}\n\x60\x60\x60'
  assert.equal(embeddedMap(input, '原文')?.name, '核验')
  assert.equal(embeddedMap('第一段\n\n' + input, '原文'), undefined)
  assert.equal(embeddedMap(input.replace('核验"', '核验'), '原文'), undefined)
  assert.equal(embeddedMap('{"验证":true}', '复核')?.children[0].value, 'true')
})

test('折叠隐藏整个子树，移动分支同移其叶子，窄屏根节点在左', () => {
  const { center, all } = branches({ name: '工作', children: ['一','二','三','四'].map(name => ({
    name, children: [{ name: '详情', children: [] }],
  })) })
  const main = layout(center, new Set(), new Map(), false)
  assert.equal(main.length, 5)
  assert.deepEqual(main.map(b => b.side), [0, 1, 1, -1, -1])
  const full = layout(center, new Set(all), new Map(), true)
  assert(full.slice(1).every(b => b.side === 1))
  const moved = layout(center, new Set(all), new Map([[center.children[0], { x: 15, y: 20 }]]), true)
  assert.equal(moved[2].x, full[2].x + 15)
  assert.equal(moved[2].y, full[2].y + 20)
  assert.deepEqual(moved.slice(3), full.slice(3))
})
