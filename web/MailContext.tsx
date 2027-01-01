import { useLayoutEffect, useRef, useState } from 'react'
import type { MailContext, MailSelection } from '../src/mail.ts'
import type { Desk, Task } from '../src/model.ts'
import { InquiryForm } from './Overall.tsx'
import { deliveries, taskLink } from './work.ts'
import { beginReferenceDrag, dragSource, ReferenceDraft, selectedDocument } from './References.tsx'
import { quoteText } from '../src/quote-text.ts'
import { deliveryStart } from './delivery-selection.ts'
import './context.css'

type Anchor = { desk: Desk; context: MailContext }

function describe({ desk, context }: Anchor) {
  const task = desk.tasks.find(t => t.id === context.taskId)
  const title = context.taskId === undefined ? '页面选区' : `工作 #${context.taskId}${task ? ' · ' + task.goal : ''}`
  const versions = task && context.runId ? deliveries(task) : []
  const index = versions.findIndex(r => r.id === context.runId)
  const version = index < 0 ? context.runId : `第 ${versions.length - index} 版交付（${index ? '历史旧版' : '最新版'} · ${context.runId}）`
  return { task, title, source: [version && `正在读：${version}`, context.selection?.sourceLabel].filter(Boolean).join(' · ') }
}

export function DraftAnchor({ desk, context, change }: Anchor & { change: (context?: MailContext) => void }) {
  if (context.references) return <ReferenceDraft refs={context.references} change={change}/>
  const { title, source } = describe({ desk, context })
  const { taskId, runId, selection } = context
  return <div className="ctx-anchor">
    <div className="ctx-top">
      <span>现场上下文 · {title}</span>
      <span>
        {selection && taskId !== undefined && <button type="button" onClick={() => change({ taskId, runId })}>移除选区</button>}
        <button type="button" onClick={() => change()}>移除上下文</button>
      </span>
    </div>
    {source && <div><strong>精确出处：</strong>{source}</div>}
    {selection && <div className="ctx-quote">“{selection.excerpt}”</div>}
    <div className="ctx-bound">仅作为本条私聊参考发给该成员，不写入工作黑板，不转为成果追问或正式意见。</div>
  </div>
}

export function postLabel(id: string, who: string) {
  return `共享黑板 · #${id} · ${who}`.slice(0, 120).toWellFormed()
}

export function SentAnchor({ desk, context }: Anchor) {
  const { task, title, source } = describe({ desk, context })
  const { selection, runId } = context
  const plate = <>
    <strong>出处铭牌 · {title}{source && ' · ' + source}{task && ' ↗'}</strong>
    {selection && <span>摘引：“{selection.excerpt}”</span>}
  </>
  if (!task) return <div className="cite-plate">{plate}</div>
  const post = selection?.section === 'blackboard' && task.board.find(p => postLabel(String(p.id), p.author) === selection.sourceLabel)
  return <a className="cite-plate" href={taskLink(task, runId)} data-post-id={post ? post.id : undefined}
    data-context-section={selection?.section ?? (runId ? 'delivery' : 'overview')}
    data-context-label={selection?.sourceLabel} data-context-excerpt={selection?.excerpt}>{plate}</a>
}

const excluded = [
  'input', 'textarea', 'select', 'form', '[contenteditable]', '[inert]', '[hidden]',
  'dialog', '[role="dialog"]', '[popover]', '.capabilities', '.sb-editor', '.settings', '.team .person',
  '.companion', '.mail-panel', '.mail-message', '.today-conversations', '.today-source',
  '.task-inquiries', '.correspondence', '.sel-bar', '.ctx-anchor', '.cite-plate',
].join(',')

function sourceOf(node: Element, range: Range): Pick<MailSelection, 'section' | 'sourceLabel'> {
  const block = node.closest<HTMLElement>('[data-context-section]')
  const section = block?.dataset.contextSection as MailSelection['section'] | undefined
  const label = block?.dataset.contextLabel
  if (section === 'code') {
    const file = node.closest('details')?.querySelector('summary code')?.textContent
    const start = range.startContainer.parentElement?.closest('.delivery-code pre > span')
    const end = range.endContainer.parentElement?.closest('.delivery-code pre > span')
    const lines = start && Array.from(start.parentElement!.children)
    const position = lines && `补丁 L${lines.indexOf(start) + 1}${end && end !== start && lines.includes(end) ? `-L${lines.indexOf(end) + 1}` : ''}`
    return { section, sourceLabel: ['代码变更', file, position].filter(Boolean).join(' · ') }
  }
  if (section === 'delivery') {
    if (node.closest('.feedback, [data-target="evidence"], .art-entry, .art-links')) return { section: 'overview', sourceLabel: '成果与协作' }
    const line = node.closest<HTMLElement>('[data-source-line]')?.dataset.sourceLine ?? node.closest<HTMLElement>('[data-context-line]')?.dataset.contextLine
    return { section, sourceLabel: line ? `交付正文 · L${line}` : '交付正文' }
  }
  if (section && label) return { section, sourceLabel: label }
  const heading = node.closest('section, article')?.querySelector('h1,h2') ?? document.querySelector('main h1')
  return { section: 'overview', sourceLabel: heading?.textContent?.trim() || '页面概览' }
}

function readingId(taskId?: number) {
  if (taskId === undefined) return
  return document.querySelector<HTMLElement>(`.work-results[data-task-id="${taskId}"]`)?.dataset.readingId
}

function readSelection(taskId?: number) {
  const selected = window.getSelection()
  if (!selected || selected.isCollapsed || selected.rangeCount !== 1) return
  if (document.activeElement?.matches('input, textarea, select, [contenteditable]') || document.querySelector('dialog[open], :popover-open')) return
  const range = selected.getRangeAt(0)
  const common = range.commonAncestorContainer
  const node = common instanceof Element ? common : common.parentElement
  if (!node?.closest('main') || node.closest(excluded)) return
  for (const child of node.querySelectorAll(excluded)) if (range.intersectsNode(child)) return
  const excerpt = quoteText(selected.toString().trim())
  if (!excerpt) return
  const selectedVersion: MailContext | undefined = selectedDocument(node, range)
  if (selectedVersion) return { context: selectedVersion, range }
  const { section, sourceLabel } = sourceOf(node, range)
  const runId = readingId(taskId)
  const passage = node.closest<HTMLElement>('.ref-passage pre[data-delivery-part]')
  const part = passage?.dataset.deliveryPart
  if (passage && taskId && runId && (part === 'output' || part === 'evidence')) {
    const prefix = new Range()
    prefix.selectNodeContents(passage)
    prefix.setEnd(range.startContainer, range.startOffset)
    const text = range.toString()
    const start = prefix.toString().length + text.length - text.trimStart().length
    if (passage.textContent?.startsWith(excerpt, start)) {
      const context: MailContext = { references: [{ kind: 'evidence', taskId, runId, part, start, excerpt }] }
      return { context, range }
    }
  }
  const start = runId && section === 'delivery' ? deliveryStart(node, range, excerpt) : undefined
  const selection = { section, sourceLabel: sourceLabel.slice(0, 120).toWellFormed(), excerpt, start }
  const context: MailContext = taskId === undefined ? { selection } : { taskId, runId, selection }
  return { context, range }
}

function selectedDelivery(context?: MailContext) {
  const ref = context?.references?.[0]
  return ref?.kind === 'evidence' ? ref : undefined
}

let selectionOnClick: MailContext | undefined

export function workContext(task: Task): MailContext {
  return { taskId: task.id, runId: readingId(task.id) }
}

export function pageContext(task?: Task): MailContext | undefined {
  const snapshot = selectionOnClick ?? readSelection(task?.id)?.context
  selectionOnClick = undefined
  if (snapshot && (snapshot.taskId ?? selectedDelivery(snapshot)?.taskId) === task?.id) {
    window.getSelection()?.removeAllRanges()
    return snapshot
  }
  if (task) return workContext(task)
}

type SelectionProps = { task: Task | undefined; onChat: (context: MailContext) => void; onInquiry: (id: number) => void }

export function PageSelection({ task, onChat, onInquiry }: SelectionProps) {
  const taskId = task?.id
  const [bar, show] = useState<{ context: MailContext; top: number; left: number }>()
  const [inquiry, ask] = useState<MailContext>()
  const toolbar = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    let pressed: { control: Element; context: MailContext; route: string } | undefined
    let focused = false
    function update() {
      const current = readSelection(taskId)
      if (!current) {
        focused = false
        return show(undefined)
      }
      const rect = current.range.getBoundingClientRect()
      const top = rect.top > 60 ? rect.top - 54 : Math.min(innerHeight - 60, rect.bottom + 8)
      show({ context: current.context, top, left: Math.max(8, Math.min(innerWidth - 280, rect.left)) })
    }
    function reset() {
      pressed = undefined
      selectionOnClick = undefined
    }
    function dismiss() {
      reset()
      show(undefined)
      if (readSelection(taskId)) window.getSelection()?.removeAllRanges()
    }
    function down(event: PointerEvent) {
      reset()
      const control = (event.target as Element).closest('button, a')
      if (!control || event.button !== 0 || control.closest('.sel-bar')) return
      const current = readSelection(taskId)
      if (current) pressed = { control, context: current.context, route: location.hash }
    }
    function click(event: MouseEvent) {
      const control = (event.target as Element).closest('button, a')
      if (pressed && control === pressed.control && pressed.route === location.hash) selectionOnClick = pressed.context
      pressed = undefined
      if (event.detail && control?.matches('.art-excerpts button, .req-title') && control.contains(window.getSelection()?.anchorNode ?? null) && readSelection(taskId)) {
        event.preventDefault()
        event.stopPropagation()
        reset()
      }
    }
    function key(event: KeyboardEvent) {
      reset()
      if (event.key === 'Escape' && toolbar.current) {
        event.stopPropagation()
        dismiss()
      }
      if (event.key === 'Tab' && !event.shiftKey && !focused && toolbar.current && !toolbar.current.contains(event.target as Node) && readSelection(taskId)) {
        event.preventDefault()
        focused = true
        toolbar.current.querySelector('button')?.focus({ preventScroll: true })
      }
    }
    const events = new AbortController()
    const { signal } = events
    document.addEventListener('selectionchange', update, { signal })
    document.addEventListener('dragstart', event => {
      if (!event.dataTransfer || !(event.target instanceof Node)) return
      const selected = readSelection(taskId)
      if (selected && selected.range.intersectsNode(event.target)) beginReferenceDrag(event.dataTransfer, selected.context)
    }, { signal })
    document.addEventListener('pointerdown', down, { signal, capture: true })
    document.addEventListener('pointercancel', reset, { signal })
    document.addEventListener('click', click, { signal, capture: true })
    window.addEventListener('click', reset, { signal })
    window.addEventListener('keydown', key, { signal, capture: true })
    window.addEventListener('hashchange', dismiss, { signal })
    window.addEventListener('resize', update, { signal })
    window.addEventListener('scroll', update, { signal, capture: true })
    window.addEventListener('blur', reset, { signal })
    return () => { events.abort(); reset(); show(undefined); ask(undefined) }
  }, [taskId])

  const reference = inquiry ?? bar?.context
  const passage = selectedDelivery(reference)
  const source = passage ?? reference
  const run = source?.runId && task && deliveries(task).find(r => r.id === source.runId)
  if (inquiry && run) return <InquiryForm run={run} open={onInquiry} excerpt={passage?.excerpt ?? inquiry.selection?.excerpt} close={() => ask(undefined)} />
  if (!bar || source?.taskId !== taskId) return null
  const { context } = bar
  const section = passage ? 'delivery' : context.selection?.section
  function apply(route: (context: MailContext) => void) {
    window.getSelection()?.removeAllRanges()
    show(undefined)
    route(context)
  }
  return <div ref={toolbar} role="toolbar" aria-label="选区沟通动作" className="sel-bar" data-carbon="true"
    style={{ top: bar.top, left: bar.left }} onPointerDown={event => event.preventDefault()}>
    <button type="button" className="btn-dm" {...dragSource(context)} onClick={() => apply(onChat)}>带入私聊</button>
    {run && (section === 'delivery' || section === 'code') && <button type="button" className="btn-inq"
      disabled={run.agentDeleted} title={run.agentDeleted ? '原交付人已删除，无法追问。' : run.executor}
      onClick={() => apply(ask)}>追问交付人</button>}
  </div>
}
