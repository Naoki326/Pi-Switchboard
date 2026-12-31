import type { ArtifactDraft, Target } from '../../src/artifacts/contract.ts'
import type { Reading } from '../reader/useArtifact.ts'
import type { ViewContext, ViewEvent } from './protocol.ts'

type Projection = NonNullable<ArtifactDraft['projections']>[number]
export function covered(anchors: Target[], target: Target) {
  return anchors.find(a => {
    if (a.sectionId !== target.sectionId || (a.blockId && a.blockId !== target.blockId)) return false
    const r = a.range, t = target.range
    if (!r) return true
    if (!t || r.kind !== t.kind) return false
    return r.kind === 'asset' ? t.kind === 'asset' && r.assetId === t.assetId
      : t.kind !== 'asset' && t.startLine >= r.startLine && t.endLine <= r.endLine
  })
}

async function data(reading: Reading, ref: Projection['dataRef'], signal: AbortSignal) {
  let text: string
  if ('assetId' in ref) {
    const asset = reading.assets.find(a => a.id === ref.assetId)
    if (!asset || asset.byteLength > 2 * 1024 * 1024) throw Error('limit')
    if (asset.mediaType !== 'application/json' && !asset.mediaType.startsWith('text/')) throw Error('unsupported')
    const response = await fetch(reading.assetUrl(asset.id), { signal })
    if (!response.ok) throw Error('resource')
    const bytes = await response.arrayBuffer()
    if (bytes.byteLength !== asset.byteLength) throw Error('resource')
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (asset.mediaType === 'application/json') return JSON.parse(text)
  } else {
    const block = (await reading.readSection(ref.sectionId)).blocks.find(b => b.id === ref.blockId)
    if (!block || !('text' in block)) throw Error('resource')
    text = block.text
  }
  try { return JSON.parse(text) } catch { return text }
}

export async function contextFor(reading: Reading, projection: Projection, signal: AbortSignal): Promise<ViewContext> {
  const { anchors, dataRef } = projection
  const value = await data(reading, dataRef, signal)
  const sections: ViewContext['sections'] = []
  for (const id of new Set(anchors.map(a => a.sectionId))) {
    signal.throwIfAborted()
    const section = await reading.readSection(id)
    const scope = anchors.filter(a => a.sectionId === id)
    const blocks = section.blocks.flatMap(block => {
      const matches = scope.filter(a => !a.blockId || a.blockId === block.id)
      if (!matches.length) return []
      let text = 'text' in block ? block.text : block.name
      if (matches.every(a => a.range && a.range.kind !== 'asset')) {
        const lines = text.split(/\r\n?|\n/)
        text = matches.map(({ range: r }) => r && r.kind !== 'asset' ? lines.slice(r.startLine - 1, r.endLine).join('\n') : '').join('\n')
      }
      return [{ id: block.id, text }]
    })
    sections.push({ id, title: section.title, blocks })
  }
  return { title: reading.title, version: reading.runId, sections, projection: value, anchors, assetIds: reading.assets.map(a => a.id) }
}

// One in flight. Replace continuous samples, never replay stale slider positions after a click.
export function eventQueue(send: (event: ViewEvent, native?: Event) => boolean) {
  const pending = new Map<string | symbol, { event: ViewEvent; native?: Event }>()
  let busy = true, closed = false, next = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  function pump() {
    if (busy || closed || timer || !pending.size) return
    const wait = next - performance.now()
    if (wait > 0) {
      timer = setTimeout(() => { timer = undefined; pump() }, Math.ceil(wait))
      return
    }
    const [key, item] = pending.entries().next().value!
    if (send(item.event, item.native)) {
      pending.delete(key)
      busy = true
    }
    next = performance.now() + 36
    if (!busy) pump()
  }
  return {
    push(event: ViewEvent, native?: Event) {
      if (closed) return
      const key = event.type === 'select' ? Symbol() : event.type === 'input' ? 'input:' + event.key : event.type
      pending.delete(key)
      pending.set(key, { event, native })
      pump()
    },
    ready() { busy = false; pump() },
    close() { closed = true; clearTimeout(timer); pending.clear() },
  }
}
