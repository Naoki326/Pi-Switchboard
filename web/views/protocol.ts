import type { Target } from '../../src/artifacts/contract.ts'

export type ViewContext = {
  legacy?: true
  title: string
  version: string
  sections: { id: string; title: string; blocks: { id: string; text: string }[] }[]
  anchors?: Target[]
  projection: unknown
  assetIds: string[]
}
export type ViewEvent =
  | { type: 'select' | 'input'; key: string; value?: string | number | boolean }
  | { type: 'focus'; target: Target }
  | { type: 'resize'; width: number; height: number }
  | { type: 'viewport'; start: number; end: number }
export type ViewResult = { tree: unknown; selection?: Target }
export type ViewError = 'unsupported' | 'protocol' | 'compute' | 'timeout' | 'limit' | 'selection'

export function contextData({ legacy, title, version, sections, projection, assetIds, anchors }: ViewContext) {
  return {
    title, version, projection, assetIds, ...(legacy && { legacy: true }), ...(anchors && { anchors }),
    sections: sections.map(({ id, title, blocks }) => ({ id, title, blocks: blocks.map(({ id, text }) => ({ id, text })) })),
  }
}

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a)) return false
  return Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([key, value]) =>
    Object.hasOwn(b, key) && same(value, Reflect.get(b, key)))
}

export function eventData(event: ViewEvent, targets: Target[]) {
  switch (event.type) {
    case 'select': case 'input': return { type: event.type, key: event.key, value: event.value }
    case 'resize': return { type: event.type, width: event.width, height: event.height }
    case 'viewport': return { type: event.type, start: event.start, end: event.end }
    case 'focus': {
      const target = targets.find(t => same(event.target, t))
      if (target) return { type: event.type, target }
    }
  }
  throw Error('selection')
}

export function bounded(text: string, bytes: number) {
  if (typeof text !== 'string' || text.length > bytes || new TextEncoder().encode(text).length > bytes) throw Error('limit')
  return text
}

function checkDepth(value: unknown, depth = 1) {
  if (!value || typeof value !== 'object') return
  if (depth > 32) throw Error('limit')
  for (const child of Object.values(value)) checkDepth(child, depth + 1)
}

export function reply(message: unknown, instance: string, seq: number, targets: Target[], user: boolean): ViewResult | 'ready' {
  if (!message || typeof message !== 'object') throw Error('protocol')
  const { id, api, n, type, data } = message as Record<string, unknown>
  if (id !== instance || api !== 1 || n !== seq) throw Error('protocol')
  if (type === 'error') throw Error(data === 'limit' || data === 'unsupported' || data === 'timeout' ? data : 'compute')
  if (!seq && type === 'ready' && data === undefined) return 'ready'
  if (!seq || type !== 'result' || typeof data !== 'string') throw Error('protocol')
  const result = JSON.parse(bounded(data, 256 * 1024))
  if (!result || !Object.hasOwn(result, 'tree') || Object.keys(result).some(k => k !== 'tree' && k !== 'selection')) throw Error('protocol')
  checkDepth(result.tree)
  if (!Object.hasOwn(result, 'selection')) return { tree: result.tree }
  const target = user && targets.find(t => same(result.selection, t))
  if (!target) throw Error('selection')
  return { tree: result.tree, selection: target }
}
