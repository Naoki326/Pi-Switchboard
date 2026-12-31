import type { ArtifactDraft, Block, Target } from '../src/artifacts/contract.ts'
import type { Reading } from './reader/useArtifact.ts'
import { parser, prose } from './artifact.ts'
export interface Topic {
  name: string
  children: Topic[]
  id?: string
  code?: string
  value?: string
  note?: string
  source?: string
  change?: string
  ref?: string[]
  depth?: number
  target?: Target
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

type Input = Omit<Topic, 'children' | 'value' | 'ref' | 'target'> & {
  children?: Input[]; value?: string | number | boolean; ref?: string | string[]
}

function native(value: unknown): value is Input {
  return record(value) && typeof value.name === 'string' && !!value.name.trim() &&
    (value.children === undefined || (Array.isArray(value.children) && value.children.every(native))) &&
    ['id', 'note', 'code', 'source', 'change'].every(k => value[k] === undefined || typeof value[k] === 'string') &&
    (value.value === undefined || ['string', 'number', 'boolean'].includes(typeof value.value)) &&
    (value.depth === undefined || Number.isInteger(value.depth)) &&
    (value.ref === undefined || typeof value.ref === 'string' || (Array.isArray(value.ref) && value.ref.every(id => typeof id === 'string')))
}

function structured(value: unknown, name: string): Topic {
  if (!record(value) && !Array.isArray(value)) return { name, value: String(value), children: [] }
  const isArray = Array.isArray(value)
  const children = Object.entries(value).map(([key, item]) => {
    const label = isArray ? record(item) && typeof item.name === 'string' ? item.name : `第 ${Number(key) + 1} 项` : key
    return structured(item, label)
  })
  return { name, children }
}

export function jsonMap(text: string, title: string): Topic | undefined {
  try {
    const data: unknown = JSON.parse(text)
    if (native(data) && Array.isArray(data.children)) {
      const adapt = (n: Input): Topic => ({ name: n.name, code: n.code, note: n.note, id: n.id, source: n.source,
        ref: typeof n.ref === 'string' ? [n.ref] : n.ref, change: n.change, depth: n.depth, value: n.value === undefined ? undefined : String(n.value),
        children: (n.children ?? []).map(adapt) })
      return adapt(data)
    }
    if (record(data) || Array.isArray(data)) return structured(data, title)
  } catch { /* 非 JSON 或无法构造树时仍可按原文阅读。 */ }
}

function section(text: string): Topic {
  const name = text.split(/\n|[。！？；]/, 1)[0].trim() || text
  return { name, note: name === text ? undefined : text, children: [] }
}

export function embeddedMap(text: string, title: string) {
  const source = text.trim()
  const block = /^\x60{3}(?:mindmap|json)\s*\n([\s\S]*?)\n\x60{3}$/.exec(source)
  if (block || /^[\[{]/.test(source)) return jsonMap(block?.[1] ?? source, title)
}

function material(parent: Topic, sectionId: string, block: Block, legacy: boolean) {
  const base = { sectionId, blockId: block.id }
  if (!('text' in block)) {
    parent.children.push({ name: block.name, target: base, children: [] })
    return
  }
  if (block.kind === 'diagram') {
    const tree = embeddedMap(block.text, parent.name)
    if (tree && legacy) Object.assign(parent, tree, { target: base })
    else parent.children.push({ ...tree, name: tree?.name ?? '图示', children: tree?.children ?? [], target: base })
    return
  }
  if (block.kind !== 'markdown' && block.kind !== 'table') {
    parent.children.push({ ...section(block.kind === 'code' ? '代码片段' : block.text), target: base })
    return
  }
  const stack = [{ level: 0, node: parent }]
  for (const part of parser.parse(block.text).children) {
    const at = (line = 1): Target => ({ ...base, range: { kind: 'text' as const, startLine: line, endLine: line } })
    const target = at(part.position?.start.line)
    if (part.type === 'heading') {
      if (legacy && part.position?.start.line === 1) continue
      while (stack.at(-1)!.level >= part.depth) stack.pop()
      const node = { name: prose(part), target, children: [] }
      stack.at(-1)!.node.children.push(node)
      stack.push({ level: part.depth, node })
      continue
    }
    const node = stack.at(-1)!.node
    if (part.type === 'list') {
      for (const item of part.children) node.children.push({ ...section(prose(item)), target: at(item.position?.start.line) })
    } else if (part.type === 'table') {
      const labels = part.children[0].children.map(prose)
      for (const row of part.children.slice(1)) {
        const cells = row.children.map(prose)
        node.children.push({ name: cells[0] || '表格行', children: [], target: at(row.position?.start.line),
          note: cells.map((value, i) => `${labels[i] ?? i + 1}：${value}`).join('\n') })
      }
    } else if (part.type === 'code') {
      const tree = part.lang === 'mindmap' && embeddedMap(part.value, '思维导图')
      node.children.push({ ...(tree || { name: '代码片段', note: part.value, children: [] }), target })
    } else if (prose(part)) node.children.push({ ...section(prose(part)), target })
  }
}

export async function readingMap(reading: Reading): Promise<Topic> {
  const legacy = reading.kind === 'legacy'
  const entries = reading.sections
  const nodes = new Map(entries.map(s => [s.id, { name: s.title, target: { sectionId: s.id }, children: [] } as Topic]))
  if (!legacy) {
    const hints = await reading.readHints().catch(() => undefined)
    if (hints?.map) {
      function adapt(n: NonNullable<ArtifactDraft['map']>): Topic {
        return { ...n, ref: n.ref ? [n.ref] : undefined, children: n.children.map(adapt),
          target: n.target && nodes.has(n.target.sectionId) ? n.target : undefined }
      }
      return adapt(hints.map)
    }
  }
  const root: Topic = { name: reading.title, children: [] }
  const json = legacy && entries.length > 1 && entries.at(-1)?.title === '原件' && entries.at(-1)?.line === 1
  for (const entry of json ? entries.slice(0, -1) : entries) {
    const node = nodes.get(entry.id)!
    const parent = entry.parentId ? nodes.get(entry.parentId) : root
    if (parent) parent.children.push(node)
    if (!legacy && entries.length > 32) continue
    const part = await reading.readSection(entry.id).catch(() => undefined)
    if (!part) { node.note = '区块读取失败，请在正文重试。'; continue }
    for (const block of part.blocks) {
      if (json && 'text' in block) node.value = block.text
      else material(node, entry.id, block, legacy)
    }
  }
  if (!entries.length) root.note = '本版没有可读区块。'
  const only = root.children[0]
  return legacy && root.children.length === 1 && (only.children.length || only.target?.blockId) ? only : root
}

export function branchAt(all: Branch[], target: Target) {
  const matches = all.filter(n => n.topic.target?.sectionId === target.sectionId)
  const blocks = matches.filter(n => n.topic.target?.blockId === target.blockId)
  const range = target.range
  return blocks.find(n => {
    const r = n.topic.target?.range
    return r && range && r.kind === range.kind && (r.kind === 'asset' ? range.kind === 'asset' && r.assetId === range.assetId
      : range.kind !== 'asset' && r.startLine === range.startLine)
  }) ?? blocks[0] ?? matches[0]
}

export type Point = { x: number; y: number }
export type Branch = { topic: Topic; key: string; level: number; parent?: Branch; children: Branch[]; color: number }
export function branches(root: Topic) {
  const all: Branch[] = []
  const byId = new Map<string, Branch | null>()
  function visit(topic: Topic, key: string, color: number, parent?: Branch): Branch {
    const node: Branch = { topic, parent, key, color, level: parent ? parent.level + 1 : 0, children: [] }
    all.push(node)
    if (topic.id) byId.set(topic.id, byId.has(topic.id) ? null : node)
    node.children = topic.children.map((child, i) => visit(child, `${key}.${i + 1}`, parent ? color : i, node))
    return node
  }
  const center = visit(root, '0', 0)
  return { center, all, byId }
}

export type Box = Point & { node: Branch; width: number; side: number; path?: string }
export function layout(center: Branch, open: Set<Branch>, offsets: Map<Branch, Point>, narrow: boolean) {
  // 先按可见子树分配垂直空间，再从中心向两侧排版。手机用单侧，保留可读字号。
  const spans = new Map<Branch, number>()
  function measure(node: Branch): number {
    const children = open.has(node) ? node.children.reduce((sum, n) => sum + measure(n), 0) : 0
    const height = Math.max(children, node.level === 1 ? 106 : 84)
    spans.set(node, height)
    return height
  }
  const root = { node: center, x: 0, y: 0, width: narrow ? 124 : 196, side: 0 }
  const boxes: Box[] = [root]
  function place(parent: Box, children: Branch[], side: number) {
    const gap = parent === root ? 24 : 0
    let top = parent.y - (children.reduce((sum, n) => sum + spans.get(n)!, 0) + gap * (children.length - 1)) / 2
    for (const node of children) {
      const dy = spans.get(node)!
      const offset = offsets.get(node)
      const width = narrow ? 160 : node.level === 1 ? 204 : 190
      const start = parent.x + side * parent.width / 2
      const x = start + side * ((narrow ? 42 : 74) + width / 2) + (offset?.x ?? 0)
      const y = top + dy / 2 + (offset?.y ?? 0)
      const end = x - side * width / 2, mid = (start + end) / 2
      const box = { node, x, y, width, side, path: `M${start} ${parent.y} C${mid} ${parent.y} ${mid} ${y} ${end} ${y}` }
      boxes.push(box)
      if (open.has(node)) place(box, node.children, side)
      top += dy + gap
    }
  }
  center.children.forEach(measure)
  if (narrow) place(root, center.children, 1)
  else for (const side of [1, -1]) place(root, center.children.filter(n => n.color % 2 === (side === 1 ? 0 : 1)), side)
  return boxes
}
