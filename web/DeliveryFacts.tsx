import type { Desk, Task } from '../src/model.ts'
import { deliveryFacts } from '../src/delivery-facts.ts'
import { attempt, taskLink } from './work.ts'

export function DeliveryFacts({ task, desk, reading, summary }: { task: Task; desk: Desk; reading?: string; summary?: boolean }) {
  const parent = desk.tasks.find(t => t.id === task.parentTaskId && t.projectId === task.projectId)
  const { latestDeliveryRunId, acceptedRunId, lastAcceptedRunId, adoptions } = deliveryFacts(task, parent?.overall)
  if (!adoptions.length && (!latestDeliveryRunId || (task.runs.length === 1 && !lastAcceptedRunId))) return null
  function link(label: string, id: string, source = task) {
    const text = `${label} · ${attempt(source, id)}`
    return summary ? <span>{text}</span> : <a href={taskLink(source, id)}>{text}</a>
  }
  // Several requirements can use the same child delivery.
  const choices = new Map(adoptions.map(a => [a.runId + a.decision, a]))
  return <nav className="delivery-facts" aria-label="交付对照">
    {reading && link('所读交付', reading)}
    {latestDeliveryRunId && link('最新交付', latestDeliveryRunId)}
    {[...choices.values()].map(a => {
      const child = desk.tasks.find(t => t.id === a.childTaskId && t.projectId === task.projectId)
      const use = a.decision === 'part' ? '部分采用' : '全部采用'
      return child && <span key={a.reviewId}>
        {link(parent ? `父任务${use}` : `当前${use} · 子任务 #${child.id}`, a.runId, child)}
      </span>
    })}
    {summary && reading && <span>所读版上线记录 · {task.runs.find(run => run.id === reading)?.release?.relation === 'current' ? '当前运行中'
      : task.runs.find(run => run.id === reading)?.release ? '有记录，请核对服务版本' : '无记录'}</span>}
    {acceptedRunId ? link('本周期验收', acceptedRunId) : lastAcceptedRunId && link('上次验收', lastAcceptedRunId)}
  </nav>
}
