import { useEffect, useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import type { Target } from '../../src/artifacts/contract.ts'
import { summaryItems, summaryLength, type SummaryItem } from './summary.ts'
import type { Reading } from './useArtifact.ts'
import './summary.css'

export function Summary({ reading, onLocate }: { reading: Reading; onLocate: (target: Target) => void }) {
  const [count, setCount] = useState(8)
  const [result, setResult] = useState<{ reading: Reading; items: SummaryItem[]; count: number }>()
  const current = result?.reading === reading ? result : undefined
  useEffect(() => {
    let active = true
    summaryItems(reading, 0, count).then(items => {
      if (active) setResult({ reading, items, count })
    })
    return () => { active = false }
  }, [reading, count])
  return <section className="reader-brief" aria-label="作品摘要">
    <small>作品摘要 · 点选片段回到正文</small>
    {current?.items.map(({ source, title, text, target }, i) => <button type="button" key={i}
      className="reader-excerpt" onClick={() => onLocate(target)}>
      <b>{title}<ArrowUpRight aria-hidden="true"/></b>
      <span>{text}</span><small>{source}</small>
    </button>)}
    {current?.count !== count ? <p role="status">正在读取摘要…</p>
      : !current.items.length ? <p>本版没有可定位的正文，请查看核对资料。</p>
      : count < summaryLength(reading) && <button type="button" onClick={() => setCount(count + 8)}>继续查看摘要</button>}
  </section>
}
