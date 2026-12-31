import type { RunSummary, Task } from '../src/model.ts'
import { attempt, questionFor, statuses, taskLink, transferFor } from './work.ts'
import { FeedbackContinuation, FeedbackHistory } from './FeedbackContinuation.tsx'
import './feedback.css'

function progress(task: Task, run: RunSummary) {
  const { response, gap, checkRunId } = run.feedback!
  const accepted = task.acceptances.find(a => a.cycle === run.cycle)
  if (response) {
    const next = accepted ? accepted.runId === run.id ? '已验收此版' : accepted.runId ? `本周期已验收${attempt(task, accepted.runId)}成果` : '本周期已验收'
      : run.rejectedAt ? '此版已退回，尚未启动新的修改' : task.canceledAt ? '工作已取消'
      : task.ownerAgentId === null ? '请作为负责人核对成果，另行决定是否验收' : '请查看成果，决定是否验收'
    return { status: '已有回应交付', next }
  }
  if (run.status === 'running') return { status: '处理中', next: checkRunId ? `等${task.owner}核对交回成果` : `等${run.executor}交回成果` }
  const question = questionFor(task, run)
  const block = gap || (question && !question.answer && question.text) || run.error || (run.status !== 'succeeded' && statuses[run.status])
  const next = accepted ? '本周期已验收，要求新交付请明确重开' : task.canceledAt ? '工作已取消，继续处理请先重新开启'
    : question && !question.answer ? '请答复待决问题' : `尚未交回回应成果，待${task.owner}安排${block ? '处理阻塞' : '补充'}`
  return { status: block ? '受阻' : '待处理', block, next }
}

export function Feedback({ task, source, read, close }: {
  task: Task; source: RunSummary; read?: (id: string) => void; close?: () => void
}) {
  const attempts = task.runs.filter(r => r.feedback && r.sourceRunId === source.id)
  if (!attempts.length) return null
  return <section className="feedback" aria-label="意见跟进" data-target="feedback">
    <h3>意见跟进</h3>
    {Array.from(Map.groupBy(attempts, r => r.feedback!.id).values(), runs => {
      const [run] = runs
      const { response, owner, ownerChangeId, checked } = run.feedback!
      const transferred = !response && run.cycle === task.cycle && ownerChangeId !== (transferFor(task)?.id ?? null)
      const { status, block, next } = progress(task, run)
      const label = `${response ? '打开回应交付' : '查看处理记录'} · ${attempt(task, run.id)}`
      return <article key={run.id}>
        <div><strong>{status}</strong> · 负责人{transferred ? task.owner : owner} · {transferred && `当时负责人${owner} · `}执行者{run.executor}</div>
        <p>{run.question}</p>
        {response && <div>{response.kind === 'unchanged' ? '维持原状报告 · 未改代码' : response.kind === 'revision' ? '修改成果' : '修订报告'}
          <p>核查依据：{response.evidence}</p>
          {response.kind === 'unchanged' && <><p>影响：{response.impact}</p><p>建议：{response.recommendation}</p></>}
        </div>}
        {checked && <p>负责人核对：{checked}</p>}
        {block && <p>阻塞：{block}</p>}
        <p>下一步：{next}</p>
        <FeedbackContinuation task={task} run={run}/>
        <FeedbackHistory task={task} runs={runs} close={close}/>
        {response && read ? <button onClick={() => read(run.id)}>{label}</button> : <a href={taskLink(task, run.id)} onClick={close}>{label}</a>}
      </article>
    })}
  </section>
}
