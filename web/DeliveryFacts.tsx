import type { Desk, Task } from '../src/model.ts'
import { deliveryFacts } from '../src/delivery-facts.ts'
import { attempt, taskLink } from './work.ts'

export function DeliveryFacts({ task, desk, reading, summary }: { task: Task; desk: Desk; reading?: string; summary?: boolean }) {
  const parent = desk.tasks.find(t => t.id === task.parentTaskId && t.projectId === task.projectId)
  const { latestDeliveryRunId, acceptedRunId, lastAcceptedRunId, adoptions } = deliveryFacts(task, parent?.overall)
  const run = task.runs.find(r => r.id === reading)
  const submission = run?.submission
  const latest = task.runs.find(r => r.id === latestDeliveryRunId)?.submission
  if (!adoptions.length && !latestDeliveryRunId && !submission) return null
  function link(label: string, id: string, source = task) {
    const text = `${label} · ${attempt(source, id)}`
    return summary ? <span>{text}</span> : <a href={taskLink(source, id)}>{text}</a>
  }
  // Several requirements can use the same child delivery.
  const choices = new Map(adoptions.map(a => [a.runId + a.decision, a]))
  return <nav className="delivery-facts" aria-label="交付对照">
    {submission && <strong data-kind={submission.kind}>
      {submission.kind === 'historical' ? '历史交付' : submission.kind === 'stage' ? '阶段稿 · 有缺口' : '正式交付'}
    </strong>}
    {reading && link(submission?.kind === 'stage' ? '所读' : '所读交付', reading)}
    {latestDeliveryRunId && link(latest?.kind === 'formal' ? '最新交付（正式）' : '最新交付（历史）', latestDeliveryRunId)}
    {!summary && run?.revision && <span className="submission-service">{run.release?.relation === 'current' ? '服务运行中' : run.release ? '请核对服务版本' : '服务未切换'}</span>}
    {!summary && submission && <>
      {submission.gaps.length > 0 && <div className="submission-gap">{submission.gaps.join('；')}</div>}
      <details className="submission-proof" key={submission.id}>
        <summary>查看交付依据</summary>
        <div>{submission.submitter} 提交{(submission.ownerChangeId != null) && ` · 负责人任期 #${submission.ownerChangeId}`}</div>
        {submission.kind === 'historical' && <div>按当时的记录保留，未补做核验。</div>}
        {submission.versions.document && <div>文稿版本 <code title={submission.versions.document.versionId}>{submission.versions.document.versionId.slice(0, 8)}</code></div>}
        {submission.versions.tree && <div>代码版本 <code title={submission.versions.tree}>{submission.versions.tree.slice(0, 8)}</code></div>}
        {submission.requirements.map(item => <div key={item.key}>要求　{item.text || '已取消'}{item.decision > 0 && `（修订 ${item.decision}）`}</div>)}
        {submission.verification.map((v, i) => <div key={i}>核对依据　{v}</div>)}
      </details>
    </>}
    {[...choices.values()].map(a => {
      const child = desk.tasks.find(t => t.id === a.childTaskId && t.projectId === task.projectId)
      const use = a.decision === 'part' ? '部分采用' : '全部采用'
      return child && <span key={a.reviewId}>
        {link(parent ? `父任务${use}` : `当前${use} · 子任务 #${child.id}`, a.runId, child)}
      </span>
    })}
    {summary && reading && <span>所读版上线记录 · {task.runs.find(run => run.id === reading)?.release?.relation === 'current' ? '当前运行中'
      : task.runs.find(run => run.id === reading)?.release ? '有记录，请核对服务版本' : '无记录'}</span>}
    {task.startingRunId && link('继续起点', task.startingRunId)}
    {task.completion && link('已完成', task.completion.runId)}
    {acceptedRunId ? link('验收选定', acceptedRunId) : lastAcceptedRunId && link('上次验收', lastAcceptedRunId)}
  </nav>
}
