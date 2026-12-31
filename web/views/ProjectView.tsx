import { useEffect, useEffectEvent, useRef, useState } from 'react'
import type { Anchor, Target } from '../../src/artifacts/contract.ts'
import type { Reading } from '../reader/useArtifact.ts'
import type { ViewContext } from './protocol.ts'
import type { Choice } from './ProjectTabs.tsx'
import { openView } from './bridge.ts'
import { validateTree, type ViewNode } from './nodes.ts'
import { contextFor, covered, eventQueue } from './projection.ts'
import { Surface } from './Surface.tsx'

type Props = {
  reading: Reading; choice: Choice; target?: Anchor; openingTarget?: Anchor
  anchors?: Target[]; coverage: (anchors: Target[]) => void
  select: (anchor: Anchor) => void; fail: (reason: string) => void; ready: () => void
}

export function ProjectView({ reading, choice, target, openingTarget, anchors, coverage, select, fail, ready }: Props) {
  const root = useRef<HTMLDivElement>(null)
  const queue = useRef<ReturnType<typeof eventQueue>>(undefined)
  const own = useRef<Anchor>(undefined)
  const [tree, setTree] = useState<ViewNode>()
  const setAnchors = useEffectEvent(coverage)
  const images = reading.assets.filter(a => a.mediaType === 'image/png').map(a => a.id)
  const failed = useEffectEvent(fail)
  const mounted = useEffectEvent(ready)
  const selection = useEffectEvent(select)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const { view, projection } = choice
    const box = root.current!, pane = box.closest('.art-page')!
    let instance: ReturnType<typeof openView> | undefined
    const events = eventQueue((event, native) => instance?.update(event, native) ?? false)
    queue.current = events
    function stop() {
      controller.abort()
      events.close()
      instance?.dispose()
      observer.disconnect()
      pane.removeEventListener('scroll', viewport)
    }
    function error(code: string) {
      if (signal.aborted) return
      stop()
      failed(code)
    }
    function viewport() {
      const area = pane.getBoundingClientRect(), rect = box.getBoundingClientRect()
      if (!area.width || getComputedStyle(box).visibility === 'hidden') return
      const start = Math.max(0, Math.round(area.top - rect.top))
      events.push({ type: 'viewport', start, end: Math.max(start, Math.round(Math.min(rect.height, area.bottom - rect.top))) })
    }
    const observer = new ResizeObserver(() => {
      if (pane.clientWidth) events.push({ type: 'resize', width: box.clientWidth, height: pane.clientHeight })
    })
    async function start() {
      const [res, hints] = await Promise.all([
        fetch(reading.viewsUrl!(view.id) + '&viewDigest=' + view.digest, { signal }), reading.readHints(),
      ])
      if (!res.ok) return error('missing')
      const pkg = await res.json()
      if (pkg.digest !== view.digest || pkg.id !== view.id || pkg.version !== view.version) return error('missing')
      const spec = hints.projections?.[projection]
      let context: ViewContext
      if (reading.kind === 'legacy' && pkg.legacy) {
        const anchors: Target[] = pkg.legacy.anchors
        const sections = await Promise.all(anchors.map(async ({ sectionId, blockId }) => {
          const s = await reading.readSection(sectionId)
          const b = s.blocks.find(block => block.id === blockId)
          if (!b || !('text' in b)) throw Error('coverage')
          return { id: s.id, title: s.title, blocks: [{ id: b.id, text: b.text }] }
        }))
        context = { legacy: true, title: reading.title, version: reading.runId,
          projection: pkg.legacy.projection, anchors, sections, assetIds: [] }
      } else if (spec) context = await contextFor(reading, spec, signal)
      else return error('missing')
      if (signal.aborted) return
      setAnchors(context.anchors!)
      instance = openView({ source: pkg.module, context, targets: context.anchors!, onError: error,
        onResult(result) {
          if (signal.aborted) return
          try { setTree(validateTree(result.tree, images)) } catch { return error('tree') }
          mounted()
          if (result.selection) {
            own.current = { ...result.selection, runId: reading.runId }
            selection(own.current)
          }
          events.ready()
        },
      })
      if (signal.aborted) return instance.dispose()
      observer.observe(pane)
      pane.addEventListener('scroll', viewport)
    }
    void start().catch(e => error(e.message))
    return stop
  }, [reading, choice])
  useEffect(() => {
    if (!anchors || !target || target === own.current) return
    const match = covered(anchors, target)
    if (match) queue.current?.push({ type: 'focus', target: match })
    else if (target !== openingTarget) failed('coverage')
  }, [target, anchors, openingTarget])
  return <div ref={root} aria-label={choice.view.name} role="region">
    {tree ? <Surface tree={tree} assetIds={images} assetUrl={reading.assetUrl}
      onEvent={(event, native) => queue.current?.push(event, native)}/> : '正在打开项目视图…'}
  </div>
}
