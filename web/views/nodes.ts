export type ViewNode = { key: string } & (
  | { kind: 'stack' | 'row' | 'grid' | 'list'; children: ViewNode[] }
  | { kind: 'text'; text: string }
  | { kind: 'button'; label: string; selected?: boolean }
  | { kind: 'range'; label: string; min: number; max: number; value: number }
  | { kind: 'image'; assetId: string; alt: string }
  | { kind: 'table'; columns: string[]; rows: string[][] }
  | { kind: 'code'; text: string; startLine?: number; line?: number }
)

function check(ok: unknown): asserts ok {
  if (!ok) throw new TypeError('视图节点无效')
}

function label(value: unknown): string {
  check(typeof value === 'string' && value.trim())
  return value
}

function integer(value: unknown): number {
  check(typeof value === 'number' && Number.isSafeInteger(value))
  return value
}

export function validateTree(tree: unknown, assetIds: readonly string[] = []): ViewNode {
  const keys = new Set<string>()
  const assets = new Set(assetIds)
  let budget = 2048
  function parse(value: unknown, depth: number): ViewNode {
    check(depth <= 32 && --budget >= 0 && value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype)
    const n = value as Record<string, unknown>
    const key = label(n.key)
    check(key.length <= 128 && !keys.has(key))
    keys.add(key)
    const kind = n.kind
    function fields(...names: string[]) {
      check(Object.keys(n).every(k => k === 'kind' || k === 'key' || names.includes(k)))
    }
    switch (kind) {
      case 'stack': case 'row': case 'list': case 'grid':
        fields('children')
        check(Array.isArray(n.children) && n.children.length <= budget)
        return { kind, key, children: Array.from(n.children, child => parse(child, depth + 1)) }
      case 'text':
        fields('text')
        check(typeof n.text === 'string')
        return { kind, key, text: n.text }
      case 'button':
        fields('label', 'selected')
        check(n.selected === undefined || typeof n.selected === 'boolean')
        return { kind, key, label: label(n.label), selected: n.selected }
      case 'range': {
        fields('label', 'min', 'max', 'value')
        const min = integer(n.min), max = integer(n.max), value = integer(n.value)
        check(min < max && min <= value && value <= max)
        return { kind, key, label: label(n.label), min, max, value }
      }
      case 'image': {
        fields('assetId', 'alt')
        const assetId = label(n.assetId)
        check(/^[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_.-]{0,127}$/u.test(assetId) && assets.has(assetId))
        return { kind, key, assetId, alt: label(n.alt) }
      }
      case 'table': {
        fields('columns', 'rows')
        check(Array.isArray(n.columns) && n.columns.length && Array.isArray(n.rows))
        budget -= n.columns.length * (1 + n.rows.length)
        check(budget >= 0)
        const columns = Array.from(n.columns, label)
        const rows = Array.from(n.rows, row => {
          check(Array.isArray(row) && row.length === columns.length)
          return Array.from(row, cell => { check(typeof cell === 'string'); return cell })
        })
        return { kind, key, columns, rows }
      }
      case 'code': {
        fields('text', 'startLine', 'line')
        check(typeof n.text === 'string')
        const startLine = n.startLine === undefined ? 1 : integer(n.startLine)
        const line = n.line === undefined ? startLine : integer(n.line)
        const end = startLine + n.text.split(/\r\n?|\n/).length - 1
        check(startLine > 0 && Number.isSafeInteger(end) && line >= startLine && line <= end)
        return { kind, key, text: n.text, startLine, line }
      }
      default: throw new TypeError('未知视图节点')
    }
  }
  const node = parse(tree, 1)
  if (new TextEncoder().encode(JSON.stringify(node)).length > 256 * 1024) throw new RangeError('视图过大，请分页')
  return node
}
