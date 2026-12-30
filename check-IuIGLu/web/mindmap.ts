// 成果即数据源。原生树沿用 visual-review 的字段，普通报告复用已渲染的 Markdown 结构。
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
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

type Input = Omit<Topic, 'children' | 'value' | 'depth'> & {
  children?: Input[]; value?: string | number | boolean; depth?: number
}

function native(value: unknown): value is Input {
  return record(value) && typeof value.name === 'string' && !!value.name.trim() &&
    (value.children === undefined || (Array.isArray(value.children) && value.children.every(native))) &&
    ['id', 'note', 'code', 'source', 'change'].every(k => value[k] === undefined || typeof value[k] === 'string') &&
    (value.value === undefined || ['string', 'number', 'boolean'].includes(typeof value.value)) &&
    (value.depth === undefined || Number.isInteger(value.depth)) &&
    (value.ref === undefined || (Array.isArray(value.ref) && value.ref.every(id => typeof id === 'string')))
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
        ref: n.ref, change: n.change, depth: n.depth, value: n.value === undefined ? undefined : String(n.value),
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

function list(el: Element): Topic[] {
  return Array.from(el.children, item => {
    const parts: string[] = [], children: Topic[] = []
    for (const node of item.childNodes) {
      if (node instanceof Element && node.matches('ul,ol')) children.push(...list(node))
      else parts.push(node.textContent ?? '')
    }
    return { ...section(parts.join('').trim() || '子项'), children }
  })
}

export function embeddedMap(text: string, title: string) {
  const source = text.trim()
  const block = /^\x60{3}(?:mindmap|json)\s*\n([\s\S]*?)\n\x60{3}$/.exec(source)
  if (block || /^[\[{]/.test(source)) return jsonMap(block?.[1] ?? source, title)
}

export function reportMap(el: HTMLElement, text: string, title: string): Topic {
  const root: Topic = { name: title, children: [] }
  const stack = [{ level: 0, node: root }]
  for (const part of el.children) {
    const content = part.textContent?.trim()
    if (!content) continue
    if (part.matches('h1,h2,h3,h4,h5,h6')) {
      const level = Number(part.tagName[1])
      while (stack.at(-1)!.level >= level) stack.pop()
      const node = { name: content, children: [] }
      stack.at(-1)!.node.children.push(node)
      stack.push({ level, node })
      continue
    }
    const parent = stack.at(-1)!.node
    if (part.matches('.mm-embedded')) {
      const child = embeddedMap(part.querySelector('details code')!.textContent, '思维导图')
      if (child) parent.children.push(child)
    } else if (part.matches('ul,ol')) parent.children.push(...list(part))
    else if (part instanceof HTMLTableElement) {
      const labels = Array.from(part.rows[0].cells, cell => cell.textContent)
      for (const row of Array.from(part.rows).slice(1)) {
        const cells = Array.from(row.cells, cell => cell.textContent)
        parent.children.push({ name: cells[0] || '表格行', children: [],
          note: cells.map((value, i) => `${labels[i]}：${value}`).join('\n') })
      }
    } else if (part.matches('pre')) parent.children.push({ name: '代码片段', note: content, children: [] })
    else if (parent !== root) parent.note = [parent.note, content].filter(Boolean).join('\n\n')
    else parent.children.push(section(content))
  }
  if (root.children.length === 1 && root.children[0].children.length) return root.children[0]
  if (!root.children.length) root.note = text
  return root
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
