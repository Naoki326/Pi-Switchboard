import { useState } from 'react'
import { ChevronDown, FileCode } from 'lucide-react'
import type { Activity } from '../src/model.ts'
import './source-clip.css'

function firstRead(events: Activity[]) {
  for (const event of events) {
    if (event.tool !== 'read' || !event.endedAt || event.failed) continue
    const lines = event.result.split(/\r?\n/)
    const truncated = lines.at(-1) === '[结果已截断]'
    if (truncated) lines.pop()
    const first = lines.findIndex(line => line.trim())
    if (first < 0 || event.result === '没有可读行') continue
    const start = event.detail ? event.detail.match(/^第 (\d+) 行起/)?.[1] : '1'
    const offset = start ? Number(start) : undefined
    return { id: event.id, path: event.path, lines, first, offset, truncated }
  }
}

export function SourceClip({ events }: { events: Activity[] }) {
  const [openId, setOpenId] = useState<number>()
  const read = firstRead(events)
  if (!read) return null

  const { id, path, lines, first, offset, truncated } = read
  const expanded = openId === id
  const start = expanded ? 0 : first
  const visible = expanded ? lines : lines.slice(start, start + 5)
  return <figure className="source-clip" key={id}>
    <figcaption><FileCode aria-hidden="true"/><span title={path}>{path}</span></figcaption>
    <div className="source-clip-code" tabIndex={expanded ? 0 : undefined}>
      {visible.map((line, i) => <code key={start + i}>
        {offset && <span aria-hidden="true">{offset + start + i}</span>}
        <span>{line}</span>
      </code>)}
    </div>
    <div className="source-clip-actions">
      <span>本次读取{truncated && ' · 已截断'}</span>
      <button type="button" aria-expanded={expanded} onClick={() => setOpenId(expanded ? undefined : id)}>
        {expanded ? '收起原文' : '展开原文'}<ChevronDown aria-hidden="true"/>
      </button>
    </div>
  </figure>
}
