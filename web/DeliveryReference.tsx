import { createContext, useContext, useLayoutEffect, useRef } from 'react'
import type { ContextReference } from '../src/mail-references.ts'
import type { ReportData } from './history.tsx'

type Evidence = Extract<ContextReference, { kind: 'evidence' }>
export const DeliveryReference = createContext<Evidence | undefined>(undefined)

export function ReferencedPassage({ runId, data }: { runId: string; data: ReportData }) {
  const ref = useContext(DeliveryReference)
  const mark = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    mark.current?.scrollIntoView({ block: 'center' })
  }, [runId, ref?.part, ref?.start, ref?.excerpt])
  if (!ref || ref.runId !== runId) return null
  const { part = 'output', start, excerpt } = ref
  const text = data[part]
  if (!text?.startsWith(excerpt, start)) return <p role="status">原位置已无法核对。已保存摘录：{excerpt}</p>
  const label = part === 'output' ? '交付正文' : '核验记录'
  return <section className="ref-passage">
    <strong>{label} · 引用位置</strong>
    <pre aria-label={label} data-delivery-part={part}>{text.slice(0, start)}<mark ref={mark}>{excerpt}</mark>{text.slice(start + excerpt.length)}</pre>
  </section>
}
