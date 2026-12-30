import assert from 'node:assert/strict'
import test from 'node:test'
import { branches, embeddedMap, jsonMap, layout } from '../web/mindmap.ts'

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
