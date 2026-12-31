import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, ArrowUpRight, Copy, Focus, Minus, Network, Plus, RotateCcw, X } from 'lucide-react'
import type { Target } from '../src/artifacts/contract.ts'
import { branchAt, branches, layout, type Box, type Branch, type Point, type Topic } from './mindmap.ts'
import './mindmap.css'

const palette = ['#4278e6', '#109c81', '#8d60cd', '#d57c24', '#cf5682', '#2486a6']
type View = Point & { scale: number }
const origin = { x: 0, y: 0, scale: 1 }
function fit(boxes: Box[], size: Point): View {
  const left = Math.min(...boxes.map(b => b.x - b.width / 2)) - 25
  const right = Math.max(...boxes.map(b => b.x + b.width / 2)) + 25
  const top = Math.min(...boxes.map(b => b.y)) - 55
  const bottom = Math.max(...boxes.map(b => b.y)) + 55
  const scale = Math.min(1.2, size.x / (right - left), size.y / (bottom - top))
  return { x: (size.x - (left + right) * scale) / 2, y: (size.y - (top + bottom) * scale) / 2, scale }
}
function zoom(view: View, factor: number, at: Point, from = at): View {
  const scale = Math.min(4, Math.max(.03, view.scale * factor))
  return { scale, x: at.x - (from.x - view.x) * scale / view.scale, y: at.y - (from.y - view.y) * scale / view.scale }
}
function pair(points: Map<number, Point>) {
  const [a, b] = points.values()
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.hypot(a.x - b.x, a.y - b.y) || 1 }
}
function ancestors(node: Branch) {
  const parents: Branch[] = []
  for (let p = node.parent; p; p = p.parent) parents.unshift(p)
  return parents
}

export function MindMapView({ root, runId, close, target, onLocate }: {
  root: Topic; runId: string; close?: () => void; target?: Target; onLocate?: (target: Target) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const canvas = useRef<HTMLDivElement>(null)
  const { center, all, byId } = useMemo(() => branches(root), [root])
  const [size, resize] = useState({ x: 0, y: 0 })
  const narrow = size.x < 720
  const [open, expand] = useState(new Set<Branch>())
  const [offsets, move] = useState(new Map<Branch, Point>())
  const [view, look] = useState(origin)
  const [current, select] = useState<Branch>()
  const [copied, copy] = useState('')
  const trail = useRef<{ node: Branch; open: Set<Branch>; view: View }[]>([])
  const boxes = useMemo(() => layout(center, open, offsets, narrow), [center, open, offsets, narrow])
  const middle = { x: size.x / 2, y: size.y / 2 }
  const points = useRef(new Map<number, Point>()).current
  const drag = useRef<{ start: Point; node?: Branch; moved: boolean }>(null)

  function inspect(node?: Branch) {
    trail.current = []
    copy('')
    select(node)
  }
  function arrange(next: Set<Branch>, positions = offsets) {
    inspect()
    expand(next)
    move(positions)
    look(fit(layout(center, next, positions, narrow), size))
  }
  function reset() {
    const depth = narrow ? 1 : Number.isInteger(root.depth) ? root.depth! : 2
    const initial = new Set(all.filter(n => n.level < depth))
    const positions = new Map<Branch, Point>()
    if (root.depth === undefined && fit(layout(center, initial, positions, narrow), size).scale < .8) initial.clear()
    arrange(initial, positions)
  }
  useLayoutEffect(() => {
    const modal = dialog.current, el = canvas.current!
    modal?.showModal()
    function measure() {
      const x = el.clientWidth, y = el.clientHeight
      resize(prev => prev.x === x && prev.y === y ? prev : { x, y })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    function wheel(e: WheelEvent) {
      if (!modal && !e.ctrlKey) return
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      look(v => zoom(v, Math.exp(-e.deltaY * (e.deltaMode ? .045 : .0016)), { x: e.clientX - rect.left, y: e.clientY - rect.top }))
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => { observer.disconnect(); el.removeEventListener('wheel', wheel); modal?.close() }
  }, [])
  const applied = useRef<{ target?: Target; root: Topic; size: Point }>(null)
  useLayoutEffect(() => {
    if (!size.x || !size.y) return
    const prior = applied.current
    applied.current = { target, root, size }
    if (!prior || prior.root !== root || prior.target !== target) {
      const node = target && branchAt(all, target)
      if (node) {
        trail.current = []
        focusNode(node)
      } else if (!prior || prior.root !== root) reset()
      return
    }
    const chosen = boxes.find(box => box.node === current)
    if (chosen) {
      look({ scale: view.scale, x: (narrow ? middle.x : size.x * .28) - chosen.x * view.scale,
        y: (narrow ? size.y / 5 : middle.y) - chosen.y * view.scale })
    } else if (prior.size !== size) look(fit(boxes, size))
  }, [size, target, root])

  function toggle(node: Branch) {
    const next = new Set(open)
    if (open.has(node)) next.delete(node)
    else next.add(node)
    const nextBoxes = layout(center, next, offsets, narrow)
    const adjusted = fit(nextBoxes, size)
    const after = nextBoxes.find(b => b.node === node)!
    if (adjusted.scale >= .8) return arrange(next)
    // 下钻时不要为容纳整棵树把文字缩成小点；全景另有入口。
    inspect()
    expand(next)
    const scale = narrow ? Math.min(1, size.x / 400) : Math.max(.85, view.scale)
    const x = next.has(node) ? middle.x - after.side * (narrow ? 101 : 135) * scale : middle.x
    look({ scale, x: x - after.x * scale, y: middle.y - after.y * scale })
  }
  function follow(node: Branch) {
    trail.current.push({ node: current!, view, open })
    focusNode(node)
  }
  function focusNode(node: Branch) {
    const next = new Set([...open, ...ancestors(node)])
    const box = layout(center, next, offsets, narrow).find(b => b.node === node)!
    expand(next)
    look({ x: (narrow ? middle.x : size.x * .28) - box.x, y: (narrow ? size.y / 5 : middle.y) - box.y, scale: 1 })
    copy('')
    select(node)
  }
  function back() {
    const prev = trail.current.pop()!
    expand(prev.open); look(prev.view); copy(''); select(prev.node)
  }
  function point(e: PointerEvent) {
    const rect = canvas.current!.getBoundingClientRect()
    return { x: e.clientX - rect.left, y: e.clientY - rect.top }
  }
  function down(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return
    const pos = point(e)
    points.set(e.pointerId, pos)
    const target = (e.target as Element).closest('button') ?? e.currentTarget
    target.setPointerCapture(e.pointerId)
    const node = boxes.find(b => b.node.key === target.dataset.topic)?.node
    drag.current = { start: pos, node: node !== center ? node : undefined, moved: points.size > 1 }
  }
  function pan(e: PointerEvent<HTMLDivElement>) {
    const action = drag.current
    if (!action || !points.has(e.pointerId)) return
    const prev = points.size >= 2 ? pair(points) : null
    const pos = point(e)
    points.set(e.pointerId, pos)
    if (prev) {
      const now = pair(points)
      look(v => zoom(v, now.distance / prev.distance, now, prev))
      return
    }
    const dx = pos.x - action.start.x, dy = pos.y - action.start.y
    if (!action.moved) {
      if (Math.hypot(dx, dy) < 4) return
      // 纵滑交给正文，避免浏览器发出 pointercancel 前先挪动导图。
      if (!close && e.pointerType === 'touch' && e.target === e.currentTarget && Math.abs(dy) > Math.abs(dx)) return
    }
    action.start = pos; action.moved = true
    const node = action.node
    if (node) {
      move(old => {
        const p = old.get(node) ?? origin
        return new Map(old).set(node, { x: p.x + dx / view.scale, y: p.y + dy / view.scale })
      })
    } else look(v => ({ ...v, x: v.x + dx, y: v.y + dy }))
  }
  function release(e: PointerEvent) {
    if (points.delete(e.pointerId) && points.size) drag.current = { start: [...points.values()][0], moved: true }
  }
  const topic = current?.topic
  const pending = boxes.filter(b => b.node.children.length && b.node !== center && !open.has(b.node))
  const selected = boxes.find(b => b.node === current)
  const left = selected && view.x + selected.x * view.scale > middle.x
  const body = <>
    <div className="mm-tools">
      <strong><Network/> 思维导图</strong>
      <button onClick={() => arrange(new Set())}>只看主干</button>
      <button disabled={!pending.length} onClick={() => arrange(new Set([...open, ...pending.map(b => b.node)]))}>展开一层</button>
      <button disabled={!pending.length} onClick={() => arrange(new Set(all))}>全部展开</button>
      {close && <button className="quiet" aria-label="关闭思维导图" onClick={close}><X/></button>}
    </div>
    <div className="mm-stage">
      <div className="mm-canvas" ref={canvas} onPointerDown={down} onPointerMove={pan} onPointerUp={release}
        onPointerCancel={release} onLostPointerCapture={release} onClickCapture={e => {
          if (e.detail && drag.current?.moved) e.stopPropagation()
          else if (!(e.target as Element).closest('button')) inspect()
        }}>
        <div className="mm-plane" style={{ transform: `translate(${view.x}px,${view.y}px) scale(${view.scale})` }}>
          <svg width="1" height="1" aria-hidden="true">{boxes.map(({ node, path }) => path &&
            <path key={node.key} d={path} stroke={palette[node.color % palette.length]} strokeWidth={node.level === 1 ? 4 : 2}/>)}</svg>
          {boxes.map(({ node, x, y, width, side }) => <div key={node.key} className={'mm-node ' + (side ? node.level === 1 ? 'mm-primary' : '' : 'mm-root')}
            style={{ width, left: x, top: y, color: palette[node.color % palette.length] }}>
            <button className="mm-label" data-topic={node.key} aria-pressed={node === current} onClick={() => inspect(node)}>
              <span>{node.topic.change && <b>{node.topic.change} · </b>}{node.topic.name}</span>
              {(node.topic.value || node.topic.code) && <small>{node.topic.value || node.topic.code}</small>}
            </button>
            {!!side && !!node.children.length && <button className="mm-toggle" style={{ [side > 0 ? 'right' : 'left']: -13 }}
              aria-expanded={open.has(node)} aria-label={(open.has(node) ? '收起' : '展开') + node.topic.name} onClick={() => toggle(node)}>
              {open.has(node) ? <Minus/> : <Plus/>}
            </button>}
          </div>)}
        </div>
      </div>
      {current && topic && <section className={'mm-info' + (left ? ' mm-left' : '')} key={current.key} aria-label="节点说明">
        <button className="quiet" aria-label="关闭说明" onClick={() => inspect()}><X/></button>
        {trail.current.length > 0 && <button onClick={back}><ArrowLeft/>返回引用处</button>}
        <small>{ancestors(current).map(n => n.topic.name).join(' › ') || '中心主题'}</small>
        <h2>{topic.change && `${topic.change} · `}{topic.name}</h2>
        {onLocate && topic.target && <button onClick={() => onLocate(topic.target!)}>前往正文<ArrowUpRight/></button>}
        {topic.code && <code>{topic.code}</code>}{topic.value && <strong>{topic.value}</strong>}
        {topic.note && <p>{topic.note}</p>}
        {topic.ref?.map((id, i) => {
          const target = byId.get(id)
          return target ? <button key={i} onClick={() => follow(target)}><ArrowUpRight/>{target.topic.name}</button> : <small key={i}>无法定位引用：{id}</small>
        })}
        {!!current.parent && !!current.children.length && <button onClick={() => toggle(current)}>{open.has(current) ? '收起' : '展开'}分支 · {current.children.length}</button>}
        {(topic.source || root.source) && <small>依据：{topic.source || root.source}</small>}
        <button onClick={async () => {
          const id = topic.id && byId.get(topic.id) === current ? topic.id : current.key
          const locator = `${runId}#${id}`
          try { await navigator.clipboard.writeText(locator); copy('已复制') } catch { window.prompt('复制节点 ID', locator) }
        }}><Copy/>{copied || '复制节点 ID'}</button>
      </section>}
    </div>
    <div className="mm-zoom"><small>拖动平移或移动分支 · 点节点查看说明</small>
      <button title="恢复布局" aria-label="恢复布局" onClick={reset}><RotateCcw/></button>
      <button aria-label="缩小" onClick={() => look(zoom(view, .8, middle))}><Minus/></button>
      <button onClick={() => look(zoom(view, 1 / view.scale, middle))} title="恢复 100%">{Math.round(view.scale * 100)}%</button>
      <button aria-label="放大" onClick={() => look(zoom(view, 1.25, middle))}><Plus/></button>
      <button onClick={() => look(fit(boxes, size))}><Focus/>全景</button>
    </div>
  </>
  if (!close) return <div className="mindmap mm-inline" inert={!size.x || !size.y} role="region" aria-label="成果思维导图">{body}</div>
  return createPortal(<dialog ref={dialog} className="mindmap" aria-label="成果思维导图" onCancel={e => {
    e.preventDefault(); if (current) inspect(); else close()
  }}>{body}</dialog>, document.body)
}
