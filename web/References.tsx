import { useState, type DragEvent } from 'react'
import type { Mail, MailContext } from '../src/mail.ts'
import type { ContextReference, DocumentReference } from '../src/mail-references.ts'
import type { Desk } from '../src/model.ts'
import { deliveries } from './work.ts'
import { useReport } from './ProjectQuote.tsx'
import './references.css'

export function appendContext(current: MailContext | null | undefined, next: MailContext): MailContext {
  if (!current?.references && !current?.selection) return next
  function parts({ references, taskId, runId, selection }: MailContext): ContextReference[] {
    if (references) return references
    if (!selection) return []
    const { start, excerpt } = selection
    if (taskId && runId && start !== undefined && selection.section === 'delivery') {
      return [{ kind: 'evidence', part: 'output', taskId, runId, start, excerpt }]
    }
    return [{ kind: 'clip', excerpt }]
  }
  return { references: [...parts(current), ...parts(next)] }
}

function describe(ref: ContextReference) {
  switch (ref.kind) {
    case 'document': return `文稿 · ${ref.versionId.slice(0, 8)}`
    case 'message': return `旧信 #${ref.mailId} · ${ref.part === 'question' ? '问题' : '回复'}`
    case 'work': return `工作 #${ref.taskId}`
    case 'member': return `成员 #${ref.agentId}`
    case 'evidence': return `${ref.part === 'evidence' ? '核验记录' : '交付正文'} · 工作 #${ref.taskId}`
    case 'clip': return '仅摘录'
  }
}

export function ReferenceDraft({ refs, change }: { refs: ContextReference[]; change: (context?: MailContext) => void }) {
  return <div className="ref-draft">
    <div className="ctx-top">引用 {refs.length} 项<button type="button" onClick={() => change()}>移除上下文</button></div>
    {refs.map((ref, i) => <div className="ref-item" key={i}>
      <span>{describe(ref)}</span><span className="mail-cut" title={ref.excerpt}>{ref.excerpt}</span>
      <button type="button" aria-label={`移除第 ${i + 1} 项`} onClick={() => change(refs.length === 1 ? undefined :
        { references: refs.filter((_, n) => n !== i) })}>×</button>
    </div>)}
  </div>
}

export function ReferenceLinks({ refs, mailId, reply = false }: { refs: ContextReference[]; mailId: number; reply?: boolean }) {
  return refs.map((ref, i) => {
    const href = ref.kind === 'document' ? `#artifacts/${ref.artifactId}/${ref.versionId}/${reply ? 'reply' : 'source'}/${mailId}/${i}`
      : ref.kind === 'member' ? `#agents/${ref.agentId}` : ref.kind === 'work' ? `#desk/${ref.taskId}`
      : ref.kind === 'evidence' ? `#desk/${ref.taskId}/${encodeURIComponent(ref.runId)}` : undefined
    const plate = <><strong>{reply && '答复指向 · '}{describe(ref)}{href && ' ↗'}</strong><span>{ref.excerpt}</span></>
    return href ? <a className="cite-plate" key={i} href={href}>{plate}</a> : <div key={i} className="cite-plate">{plate}</div>
  })
}

// Keep excerpts on this page. The drag payload alone cannot supply a source or an identity.
const format = 'application/x-switchboard-reference'
let dragging: MailContext | undefined
export function beginReferenceDrag(transfer: DataTransfer, context: MailContext) {
  dragging = context
  transfer.setData(format, 'reference')
  transfer.effectAllowed = 'copy'
  window.addEventListener('dragend', () => { dragging = undefined }, { once: true })
}
export function dragSource(context: MailContext) {
  return { draggable: true,
    onDragStart(event: DragEvent) { beginReferenceDrag(event.dataTransfer, context) },
    onDragEnd(event: DragEvent) {
      const picker = event.currentTarget.closest('details.ref-picker')
      if (event.dataTransfer.dropEffect === 'copy' && picker instanceof HTMLDetailsElement) picker.open = false
    },
  }
}
export function draggedContext(event: DragEvent) {
  return event.dataTransfer.types.includes(format) ? dragging : undefined
}

function choices(refs: ContextReference[], add: (context: MailContext) => void) {
  return refs.map((ref, i) => {
    const context = { references: [ref] }
    return <button key={i} type="button" {...dragSource(context)} onClick={e => {
      e.currentTarget.closest('details')!.open = false
      add(context)
    }}>{ref.excerpt}</button>
  })
}

function lines(text: string) {
  return Array.from(text.matchAll(/[^\r\n]+/g), m => ({ start: m.index, excerpt: m[0].slice(0, 600).toWellFormed() }))
    .filter(line => line.excerpt.trim())
}

type DocumentBlock = Omit<DocumentReference, 'start' | 'excerpt'>
export function DocumentChoices({ block, text, add }: { block: DocumentBlock; text: string; add: (context: MailContext) => void }) {
  const [open, show] = useState(false)
  return <details className="ref-picker" onToggle={e => show(e.currentTarget.open)}>
    <summary>引用文稿</summary>
    {open && <div><small>点选一行或拖进私聊，每行最多 600 字。也可以直接选中正文。</small>
      {choices(lines(text).map(line => ({ ...block, ...line })), add)}
    </div>}
  </details>
}

type Add = (context: MailContext) => void

function Evidence({ taskId, runId, add }: { taskId: number; runId: string; add: Add }) {
  const report = useReport(runId)
  if (report === undefined) return <small>正在读取核验材料…</small>
  if (!report?.output && !report?.evidence) return <small role="alert">核验材料不可用。</small>
  return (['evidence', 'output'] as const).map(part => report[part] && <div key={part}>
    <small>{part === 'evidence' ? '核验记录' : '交付正文'}</small>
    {choices(lines(report[part]).map(line => ({ kind: 'evidence', taskId, runId, part, ...line })), add)}
  </div>)
}

export function ReferencePicker({ desk, letters, add }: { desk: Desk; letters: Mail[]; add: Add }) {
  const [open, show] = useState(false)
  const [kind, choose] = useState('成员')
  const [key, select] = useState('')
  const sources = !open ? [] : kind === '旧消息' ? letters.filter(m => m.taskId === null && m.fromId === null).flatMap(m =>
    (['question', 'answer'] as const).flatMap(part => !m[part] ? [] : [{ id: `${m.id}:${part}`,
      label: `#${m.id} · ${m.toName} · ${part === 'question' ? '问题' : '回复'} · ${m[part].slice(0, 24)}`,
      render: () => choices(lines(m[part]!).map(line => ({ kind: 'message', mailId: m.id, part, ...line })), add) }]))
    : kind === '核验材料' ? desk.tasks.flatMap(task => deliveries(task).map(run => ({
      id: run.id, label: `#${task.id} · ${task.goal} · ${run.id}`,
      render: () => <Evidence key={run.id} taskId={task.id} runId={run.id} add={add}/>,
    }))) : []
  const source = sources.find(item => item.id === key) ?? sources[0]
  const refs: ContextReference[] = !open ? [] : kind === '成员' ? desk.agents.map(a => ({ kind: 'member', agentId: a.id, excerpt: a.name }))
    : kind === '工作' ? desk.tasks.map(t => ({ kind: 'work', taskId: t.id, excerpt: t.goal.slice(0, 600).toWellFormed() }))
    : []
  return <details className="ref-picker" onToggle={e => show(e.currentTarget.open)}>
    <summary>引用所见</summary>
    {open && <div>
      <select aria-label="材料来源" value={kind} onChange={e => { choose(e.target.value); select('') }}>
        {['成员', '工作', '旧消息', '核验材料'].map(label => <option key={label}>{label}</option>)}
      </select>
      {source && <select aria-label="选择原件" value={source.id} onChange={e => select(e.target.value)}>
        {sources.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
      </select>}
      <small>{source || refs.length ? '点选或拖到输入框。长行只取前 600 字。' : '没有可选材料。'}</small>
      {source ? source.render() : choices(refs, add)}
    </div>}
  </details>
}

function documentBlock(node: Element): DocumentBlock | undefined {
  const article = node.closest<HTMLElement>('[data-artifact-id]')
  const sectionId = node.closest<HTMLElement>('[data-section]')?.dataset.section
  const blockId = node.closest<HTMLElement>('[data-block][data-readable]')?.dataset.block
  if (article && sectionId && blockId) return { kind: 'document', artifactId: article.dataset.artifactId!,
    versionId: article.dataset.versionId!, sectionId, blockId, order: article.dataset.order === 'oldest' ? 'oldest' : 'newest' }
}

export function selectedDocument(node: Element, range: Range) {
  const ref = documentBlock(node)
  if (!ref) return
  const prefix = new Range()
  prefix.selectNodeContents(node.closest('[data-block]')!)
  prefix.setEnd(range.startContainer, range.startOffset)
  const text = range.toString()
  const start = prefix.toString().length + text.length - text.trimStart().length
  return { references: [{ ...ref, start, excerpt: text.trim().slice(0, 600).toWellFormed() }] }
}

export function visibleDocument(): MailContext | undefined {
  const top = document.querySelector('.mast')?.getBoundingClientRect().bottom ?? 0
  for (const node of document.querySelectorAll<HTMLElement>('main:not([hidden]) [data-block][data-readable]')) {
    const ref = documentBlock(node)
    const rect = node.getBoundingClientRect()
    if (!ref || rect.bottom <= top || rect.top >= innerHeight) continue
    const range = new Range()
    range.selectNodeContents(node)
    const text = range.toString()
    let start = 0
    let end = text.length
    // Locate the visible row even inside a long, wrapped text block.
    while (start < end) {
      const mid = (start + end) >>> 1
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
      let offset = mid
      let part = walker.nextNode()!
      while (offset >= part.textContent!.length) {
        offset -= part.textContent!.length
        part = walker.nextNode()!
      }
      range.setStart(part, offset)
      range.setEnd(part, offset + 1)
      if (range.getBoundingClientRect().bottom <= top) start = mid + 1
      else end = mid
    }
    const visible = text.slice(start).trimStart()
    const excerpt = visible.split(/\r?\n/, 1)[0].slice(0, 600).toWellFormed()
    if (excerpt) return { references: [{ ...ref, start: text.length - visible.length, excerpt }] }
  }
}
