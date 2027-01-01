import type { RunSummary, Task } from '../src/model.ts'
import { outstandingFeedback } from '../src/feedback-items.ts'
import { attempt } from './work.ts'

const status = { pending: '尚未回应', verified: '已验证', modified: '已修改，尚未验证', blocked: '受阻', unchanged: '建议维持原状' }

export function FeedbackItems({ task, run, onReview }: {
  task: Task; run: RunSummary; onReview?: (run: RunSummary, remaining: true) => void
}) {
  const items = run.feedback?.response?.items
  const count = outstandingFeedback(run).length
  if (!items && !count) return null
  const latest = task.runs.find(r => r.feedback?.id === run.feedback!.id)
  return <div className="feedback-items">
    <strong>{run.rejectedAt ? '回应已退回' : count ? `阶段交付 · 仍有 ${count} 项待补` : '逐项回应'}</strong> · {attempt(task, run.id)}成果
    {run.revision && <small> · 代码版本 {run.revision}</small>}
    {items && <ol>{items.map((item, index) => <li key={index}>
      <b>{item.issue}</b> · {status[item.status]}
      {item.status !== 'pending' && <>
        {item.runId !== run.id && <small> · 沿用{attempt(task, item.runId)}成果</small>}
        <p>{item.status === 'blocked' ? '阻塞' : '依据'}：{item.evidence}</p>
        {item.status === 'unchanged' ? <><p>影响：{item.impact}</p><p>建议：{item.recommendation}</p></>
          : item.next && <p>下一步：{item.next}</p>}
      </>}
    </li>)}</ol>}
    {!!count && latest?.id === run.id && task.workRevision === run.workRevision && onReview &&
      <button onClick={() => onReview(run, true)}>{run.rejectedAt ? '按原意见返修' : '补齐剩余项'}</button>}
  </div>
}
