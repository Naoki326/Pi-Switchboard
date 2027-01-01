import type { RunSummary, Task } from '../src/model.ts'
import { attempt, questionFor, queueReason, runLabel, statuses, taskLink, transferFor } from './work.ts'
import { isStage } from '../src/delivery-facts.ts'
import { queued, recovering, supervisionProgress } from '../src/progress.ts'
import { FeedbackItems } from './FeedbackItems.tsx'
import { outstandingFeedback } from '../src/feedback-items.ts'
import { FeedbackContinuation } from './FeedbackContinuation.tsx'
import './feedback.css'

function progress(task: Task, run: RunSummary) {
  const { response, gap, checkRunId } = run.feedback!
  const accepted = task.acceptances.find(a => a.runId === run.id)
  if (response) {
    const stage = isStage(run)
    const next = accepted ? '已验收此版' : run.completion ? '负责人已核对并完成'
      : run.rejectedAt ? '此版已退回，尚未启动新的修改' : task.canceledAt ? '工作已取消'
      : stage ? '仍有缺口，可从这版补充' : '已交回回应，可查看本版依据'
    return { status: stage ? '已有阶段交付' : '已有回应交付', next }
  }
  if (queued(run)) return { status: '排队中', next: `${queueReason(run)}，由${run.executor}处理` }
  if (recovering(run)) return { status: '等待接续', next: supervisionProgress(run) }
  if (run.supervision?.state === 'resumed' && run.status !== 'running') return { status: '已接续', next: supervisionProgress(run) }
  if (run.status === 'running') return { status: '处理中', next: checkRunId ? `等${task.owner}核对交回成果` : `等${run.executor}交回成果` }
  const question = questionFor(task, run)
  const block = supervisionProgress(run) || gap || (question && !question.answer && question.text) || run.error || (run.status !== 'succeeded' && statuses[run.status])
  const next = accepted ? '已验收此版，可从指定版继续' : task.canceledAt ? '工作已取消，继续处理请先重新开启'
    : question && !question.answer ? '请答复待决问题' : `尚未交回回应成果，待${task.owner}安排${block ? '处理阻塞' : '补充'}`
  return { status: block ? '受阻' : '待处理', block, next }
}

export function Feedback({ task, source, read, close, onReview }: {
  task: Task; source: RunSummary; read?: (id: string) => void; close?: () => void
  onReview?: (run: RunSummary, remaining: true) => void
}) {
  const originals = task.runs.filter(r => r.feedback?.id === r.id && r.sourceRunId === source.id)
  if (!originals.length && !source.feedback?.response?.items && !outstandingFeedback(source).length) return null
  return <section className="feedback" aria-label="意见跟进" data-target="feedback">
    <FeedbackItems task={task} run={source} onReview={onReview}/>
    {!!originals.length && <h3>意见跟进</h3>}
    {originals.map(original => <article key={original.id}>
      {original.feedback?.anchor && <small>所选片段 · {original.feedback.anchorTitle}</small>}
      <p>{original.question}</p>
      {task.runs.filter(r => r.feedback?.id === original.id).map((run, index) => {
        const { response, owner, ownerChangeId, checked, confirmedActions } = run.feedback!
        const transferred = !index && (!response || isStage(run)) && !task.closedAt && run.workRevision === task.workRevision && ownerChangeId !== (transferFor(task)?.id ?? null)
        const { status, block, next } = progress(task, run)
        const label = `${response ? '打开回应交付' : '查看处理记录'} · ${attempt(task, run.id)}`
        return <div key={run.id} className="feedback-edition">
          <div><strong>{index ? '此前记录' : status}</strong> · 负责人{transferred ? task.owner : owner} · {transferred && `当时负责人${owner} · `}执行者{run.executor}</div>
          <FeedbackItems task={task} run={run} onReview={onReview}/>
          {response && <div>{response.kind === 'unchanged' ? '维持原状报告 · 未改代码' : response.kind === 'revision' ? '修改成果' : '修订报告'}
            <p>核查依据：{response.evidence}</p>
            {response.kind === 'unchanged' && <><p>影响：{response.impact}</p><p>建议：{response.recommendation}</p></>}
          </div>}
          {checked && <p>负责人核对：{checked}</p>}
          {confirmedActions && <p>已确认操作：{confirmedActions}</p>}
          {!run.supervision && run.recovery && <p>{run.recovery}</p>}
          {block && <p>阻塞：{block}</p>}
          {!index && <><p>下一步：{next}</p><FeedbackContinuation task={task} run={run}/></>}
          {response && read ? <button onClick={() => read(run.id)}>{label}</button> : <a href={taskLink(task, run.id)} onClick={close}>
            {label}{!!index && !response && ` · ${run.executor} · ${runLabel(task, run)}`}
          </a>}
        </div>
      })}
    </article>)}
  </section>
}
