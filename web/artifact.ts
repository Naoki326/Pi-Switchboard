import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import type { Nodes } from 'mdast'

export interface TeamProposal {
  members: { name: string; role: string; instructions: string; firstAssignment: string }[]
  coordination: string
}
export interface Gallery {
  type: 'gallery'
  title: string
  images: { caption: string; src: string }[]
}
export interface Chart {
  type: 'bar-chart'
  title: string
  unit: string
  items: { label: string; value: number }[]
}
export type Visual = Gallery | Chart

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function filled(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim()
}
function team(value: unknown): value is TeamProposal {
  return record(value) && filled(value.coordination) && Array.isArray(value.members) && value.members.length > 0 &&
    value.members.every(person => record(person) && ['name', 'role', 'instructions', 'firstAssignment'].every(k => filled(person[k])))
}
function label(value: unknown) {
  return filled(value) && value.length <= 160
}

// Only static PNG data. The browser still has to decode it before we can display it.
function inlinePng(src: unknown) {
  const prefix = 'data:image/png;base64,'
  if (typeof src !== 'string' || src.length > 1_400_000 || !src.startsWith(prefix)) return false
  const base64 = src.slice(prefix.length)
  if (base64.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return false
  const bytes = atob(base64)
  if (!bytes.startsWith('\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR')) return false
  const uint = (i: number) => bytes.charCodeAt(i) * 2 ** 24 + bytes.charCodeAt(i + 1) * 65536 + bytes.charCodeAt(i + 2) * 256 + bytes.charCodeAt(i + 3)
  const width = uint(16), height = uint(20)
  if (!width || !height || width > 4096 || height > 4096 || width * height > 4_000_000) return false
  let pixels = false
  for (let i = 33; i + 12 <= bytes.length; i += uint(i) + 12) {
    const kind = bytes.slice(i + 4, i + 8)
    if (kind === 'acTL' || kind === 'IHDR') return false
    if (kind === 'IDAT' && uint(i)) pixels = true
    if (kind === 'IEND') return pixels && !uint(i) && i + 12 === bytes.length
  }
  return false
}
export function validVisual(value: unknown): value is Visual {
  if (!record(value) || !label(value.title)) return false
  if (value.type === 'gallery') return Array.isArray(value.images) && value.images.length > 0 && value.images.length <= 8 &&
    value.images.every(image => record(image) && label(image.caption) && inlinePng(image.src))
  return value.type === 'bar-chart' && typeof value.unit === 'string' && value.unit.length <= 20 &&
    Array.isArray(value.items) && value.items.length > 0 && value.items.length <= 40 &&
    value.items.every(item => record(item) && label(item.label) && typeof item.value === 'number' && item.value >= 0 && item.value <= Number.MAX_SAFE_INTEGER)
}

export function parseVisual(text: string): Visual | undefined {
  try {
    const value: unknown = JSON.parse(text)
    if (validVisual(value)) return value
  } catch { /* Keep the original code block. */ }
}

export type Heading = { line: number; title: string; depth: number }
type Cells = { columns: string[]; values: string[] }
export type Excerpt = { line: number; label: string; text: string; cells?: Cells }
export type Artifact =
  | { kind: 'team'; proposal: TeamProposal }
  | { kind: 'visual'; visual: Visual }
  | { kind: 'json' | 'map' | 'plain' }
  | { kind: 'markdown'; headings: Heading[]; excerpts: Excerpt[]; short: boolean }

export const parser = unified().use(remarkParse).use(remarkGfm)
export function prose(node: Nodes): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value
  if (node.type === 'break') return '\n'
  if (node.type === 'delete') return `~~${node.children.map(prose).join('')}~~`
  if ('children' in node) {
    const marker = node.type === 'listItem' && node.checked != null ? (node.checked ? '[x] ' : '[ ] ') : ''
    return marker + node.children.map(prose).filter(Boolean).join(['listItem','list','tableRow'].includes(node.type) ? ' · ' : '')
  }
  return ''
}
const labels = [
  ['结论', /^(?:核心结论|主要结论|结论|conclusion)/i],
  ['摘要', /^(?:摘要|概述|总结|关键发现|summary)/i],
  ['交付', /^(?:本次|开发|代码|实际|已|主要)?(?:交付|实现|改动|变更|修改|完成|成果|分工|deliverables?|changes)/i],
  ['验证', /^(?:验证|已验证|核验|核实|已核实|测试|复核|检查|回归|实测|verification|tests?)/i],
  ['待确认', /^(?:待确认|仍需确认|未实测|未测|待测|未验证|尚未|未核|待验|未完成|未通过|跳过|失败|风险|限制|遗留|待办|下一步|待补|open questions?|limitations?)/i],
] as const
function category(title: string) {
  const name = title.trim().replace(/^(?:[一二三四五六七八九十\d]+[.、)）]\s*)+/, '')
  return labels.find(([,pattern]) => pattern.test(name))?.[0]
}
// Use the same vocabulary for finding caveats and reserving excerpt slots.
const exceptions = [
  /未(?:验证|核实|核验|复验)|无法验证|\bunverified\b/i,
  /未(?:实测|测|覆盖)|待测|\bnot tested\b/i,
  /未(?:执行|运行|完成)|尚未/,
  /失败|\bfailed\b/i, /未通过|不通过/, /跳过|\bskipped\b/i,
  /仍需确认|待确认|待验证|暂不发布|暂缓上线/, /\[ \]/,
]
const caution = new RegExp(exceptions.map(pattern => pattern.source).join('|'), 'i')
// Only emphasize literal, standalone results; never infer a verdict from prose or numbers.
export function resultStyle(value: string) {
  const word = value.trim()
  if (/^(?:失败|未通过|不通过|failed)$/i.test(word)) return 'art-failure'
  if (/^(?:未验证|未实测|未测(?:试)?|未执行|未运行|跳过|待确认|unverified|not tested|skipped)$/i.test(word)) return 'art-pending'
}
export function clip(text: string, length = 190) {
  return text.length <= length ? text : text.slice(0, length).trimEnd() + '…'
}
// Do not lose a late qualification in a long paragraph or a wide table row.
export function passage(text: string, length: number) {
  if (text.length <= length) return text
  let last = -1
  for (const match of text.matchAll(new RegExp(caution, 'gi'))) last = match.index
  if (last < length - 24) return clip(text, length - 1)
  let tailStart = last - 24
  const half = Math.floor(length / 2)
  let head = clip(text, half - 1)
  // A wide row can have a literal result between a long description and a late caveat.
  // Preserve the column name and result as well as the subject and last qualification.
  const middle = /(?:^| · )([^·]{1,24}：(?:失败|未通过|不通过|failed))(?= · |$)/i.exec(text)
  if (middle && middle.index + middle[0].length > half - 1 && middle.index < tailStart) {
    if (middle.index + middle[0].length >= tailStart) tailStart = middle.index
    else head = clip(text, half - middle[1].length - 2) + middle[1] + '…'
  }
  const tail = text.slice(tailStart)
  return head + (head.length + tail.length <= length ? tail : clip(tail, length - head.length - 1))
}

// The index is an extract, never a verdict. Only top-level prose, lists and table rows
// contribute, not headings inside quoted examples, raw HTML, or fenced command output.
function markdown(text: string, forSummary = false): Artifact {
  const { children } = parser.parse(text)
  const headings: Heading[] = []
  const groups = new Map<string, (Excerpt & { signal: string })[]>()
  const sections: Heading[] = []
  const standalone = new Map<string, number>()
  let first: Excerpt | undefined
  function add(line: number, text: string, label?: string, signal = text, cells?: Cells) {
    if (!text) return
    first ??= { line, label: '原文节选', text }
    const key = label || (caution.test(signal) ? '原文提示' : undefined)
    if (!key) return
    const items = groups.get(key) ?? []
    items.push({ line, label: key, text, signal, ...(cells && { cells }) })
    groups.set(key, items)
  }
  function collect(node: Nodes, content = prose(node).trim(), tableLabel?: string, cells?: Cells) {
    if (!content) return
    const inline = node.type === 'tableRow' ? null : /^([^：:\n]{1,16})[：:]/.exec(content)
    const parent = sections.findLast(h => category(h.title))
    const title = sections.at(-1)?.title ?? ''
    // Only quote an affirmative heading over its own content, not across a subheading.
    const context = parent && parent.title !== title && caution.test(parent.title) ? `${parent.title} · ${title}` : title
    const qualified = caution.test(context) || (/^已/.test(context) && !caution.test(content) && !/^(不|并非|没有|未)/.test(content))
    const label = (inline && category(inline[1])) || (parent && category(parent.title)) || tableLabel
    const qualifier = qualified && context !== label ? context + '：' : ''
    // Column names like “失败原因” must not make an empty or successful row match a failure.
    const signal = qualifier + (node.type === 'tableRow' ? prose(node) : content)
    add(node.position!.start.line, qualifier + content, label, signal, qualifier ? undefined : cells)
  }
  for (const [i, node] of children.entries()) {
    if (node.type === 'heading') {
      const title = prose(node).trim(), line = node.position!.start.line
      while (sections.length && sections.at(-1)!.depth >= node.depth) sections.pop()
      if (title) {
        const heading = { title, depth: node.depth, line }
        headings.push(heading)
        sections.push(heading)
      }
      const section = category(title)
      const next = children[i + 1]
      const followedByText = next && (['paragraph', 'list', 'table'].includes(next.type) ||
        (next.type === 'heading' && next.depth > node.depth && !category(prose(next))))
      if (/[：:]\s*\S/.test(title) || (caution.test(title) && !followedByText)) add(line, title, section)
    } else if (node.type === 'paragraph') collect(node)
    else if (node.type === 'list') node.children.forEach(item => collect(item))
    else if (node.type === 'table') {
      const [header, ...rows] = node.children
      const columns = header.children.map(prose)
      const tableLabel = columns.map(category).find(label => label === '验证')
      for (const row of rows) {
        const values = row.children.map(prose)
        if (forSummary && values.length !== columns.length) continue
        // Mentions like “失败 0 项” must not occupy the slot for an actual failure cell.
        for (const value of values) {
          const word = value.trim().toLowerCase()
          if (resultStyle(word) && !standalone.has(word)) standalone.set(word, row.position!.start.line)
        }
        // Keep small, regular rows aligned. Wide or qualified rows retain their text and caveats.
        const aligned = columns.length >= 2 && columns.length <= 4 && values.length === columns.length &&
          columns.every(c => c && c.length <= 6) && values.every(v => v.length <= 12)
        collect(row, values.map((v, i) => `${columns[i] ? columns[i] + '：' : ''}${v}`).join(' · '),
          tableLabel, aligned ? { columns, values } : undefined)
      }
    }
  }
  const reserved = new Set(standalone.values())
  const excerpts: Excerpt[] = []
  if (first && (first.text.length <= 180 || !groups.size) && !groups.has('结论') && !groups.has('摘要') &&
      ![...groups.values()].some(rows => rows[0].line === first?.line)) excerpts.push(first)
  for (const label of [...labels.map(([name]) => name), '原文提示']) {
    const rows = groups.get(label) ?? []
    const keep = new Set(rows.slice(0, label === '交付' || label === '验证' || label === '结论' ? 2 : 1))
    // Reserve space for different kinds of exceptions, even late in a long table.
    for (const pattern of exceptions) {
      const match = rows.find(r => pattern.test(r.signal))
      if (!match) continue
      keep.add(match)
      // A first mention (e.g. “失败 0 项”) is not necessarily the only result.
      keep.add(rows.findLast(r => pattern.test(r.signal))!)
    }
    for (const row of rows) if (keep.has(row) || reserved.has(row.line)) {
      const { signal, ...item } = row
      excerpts.push(item)
    }
  }
  if (!excerpts.length && headings.length) excerpts.push({ label: '原文标题', line: headings[0].line, text: headings[0].title })
  if (!excerpts.length && children.some(node => node.type === 'html')) return { kind: 'plain' }
  const short = text.length <= 650 && text.split('\n').length <= 18 && headings.length < 2 && groups.size < 2
  return { kind: 'markdown', headings, excerpts, short }
}

export function summaryExcerpt(text: string) {
  const parsed = markdown(text, true)
  if (parsed.kind !== 'markdown') return
  return parsed.excerpts.find(item => item.label !== '原文标题' &&
    !/^(?:拟稿|原拟|原稿|草稿|弃稿|旧稿|反例|错误示例|验收结果|命令|执行命令)(?:\s*[:：]|\s*$)|^(?:npm |git |\$ )/.test(item.text))
}

export function readArtifactSource(text: string): {
  artifact: Artifact; json?: { source: string; offset: number; value: unknown }
} {
  const trimmed = text.trim()
  const fence = /^(```(json|mindmap|artifact)\s*\n)([\s\S]*?)\n```$/i.exec(trimmed)
  if (fence || /^[\[{]/.test(trimmed)) {
    try {
      const source = fence?.[3] ?? trimmed
      const value: unknown = JSON.parse(source)
      const offset = text.length - text.trimStart().length + (fence?.[1].length ?? 0)
      const json = { source, offset, value }
      if (team(value)) return { artifact: { kind: 'team', proposal: value }, json }
      if (validVisual(value)) return { artifact: { kind: 'visual', visual: value }, json }
      if (fence?.[2] === 'mindmap' || (record(value) && filled(value.name) && Array.isArray(value.children))) {
        return { artifact: { kind: 'map' }, json }
      }
      return { artifact: { kind: 'json' }, json }
    } catch { /* A report can begin with a Markdown link. */ }
  }
  try { return { artifact: markdown(text) } } catch { return { artifact: { kind: 'plain' } } }
}

export function readArtifact(text: string): Artifact {
  return readArtifactSource(text).artifact
}
