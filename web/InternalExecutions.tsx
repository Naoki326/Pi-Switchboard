import { useState } from 'react'
import type { Task } from '../src/model.ts'
import { Formatted, useReport } from './history.tsx'
import { Body } from './reader/Body.tsx'
import { useArtifact } from './reader/useArtifact.ts'
import { queueReason, time } from './work.ts'
import { executionLabels } from './internal.ts'

type Station = NonNullable<Task['internal']>[number]

export function StationArtifact({ taskId, runId }: { taskId: number; runId: string }) {
  const { reading, error, reload } = useArtifact(runId, taskId, '', true, false)
  if (error) return <p role="alert">{error} <button onClick={reload}>重试读取作品</button></p>
  if (!reading) return <small>正在读取作品…</small>
  return <section><h3>{reading.title}</h3><Body ref={null} reading={reading} selectable={false}/></section>
}

function StationReport({ taskId, item }: { taskId: number; item: Station }) {
  const report = useReport({ id: item.runId, status: item.status })
  const [show, toggle] = useState(false)
  return <>
    {report.error ? <p role="alert">{report.error} <button onClick={report.reload}>重试读取回报</button></p>
      : !report.data ? <small>正在读取回报…</small>
      : report.data.output ? <div className="report"><Formatted text={report.data.output} runId={item.runId} files={report.data.changes?.files}/></div>
      : <p>暂无文字回报</p>}
    {(item.artifact || report.data?.hasArtifact) && <details onToggle={e => toggle(e.currentTarget.open)}>
      <summary>查看作品</summary>
      {show && <StationArtifact taskId={taskId} runId={item.runId}/>}
    </details>}
  </>
}

export function StationExecution({ taskId, item }: { taskId: number; item: Station }) {
  const [open, toggle] = useState(false)
  const wait = queueReason(item)
  const status = wait ? 'queued' : item.status
  return <details className="review-note" onToggle={e => toggle(e.currentTarget.open)}>
    <summary>{item.agent} · {item.label} · {executionLabels.get(status) ?? status}
      {wait && ` · ${wait}`}{wait && !item.modelQueued && item.exclusive?.length ? `：${item.exclusive.join('、')}` : ''}
    </summary>
    <small>{time(item.startedAt)} · {item.sourceTaskId != null ? '历史工单' : '隔离工位'}</small>
    {item.sourceTaskId != null ? <p><a href={`#desk/${item.sourceTaskId}/${item.runId}`}>查看原工单 #{item.sourceTaskId} 的执行回报</a></p>
      : open && status !== 'queued' && <StationReport taskId={taskId} item={item}/>}
  </details>
}
