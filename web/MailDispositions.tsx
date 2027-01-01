import type { Mail } from '../src/mail.ts'
import type { Task } from '../src/model.ts'
import { taskLink } from './work.ts'

function outcome(task: Task, id: string) {
  const first = task.runs.find(run => run.id === id)
  if (!first) return
  const attempts = new Set([id])
  let actual = first
  let interruption: string | undefined
  for (const run of task.runs.toReversed()) {
    if (run.workRevision !== first.workRevision) continue
    const question = run.replyTo ? task.board.find(entry => entry.kind === 'question' && entry.id === run.replyTo) : undefined
    const follows = run.retryOf ?? run.resumedFrom ?? question?.runId
    if (run.feedback?.id === id || follows && attempts.has(follows)) {
      if (actual.agentId !== run.agentId) {
        if (actual.status === 'failed') interruption = `${actual.executor}执行失败`
        if (actual.status === 'interrupted') interruption = `${actual.executor}中断`
      }
      attempts.add(run.id)
      actual = run
    }
  }
  return { interruption, run: actual }
}

export function MailDispositions({ mail, tasks }: { mail: Mail; tasks: Task[] }) {
  if (!mail.dispositions) return null
  return <ul className="mail-dispositions" aria-label="处置回执">
    {mail.dispositions.map(receipt => {
      const task = tasks.find(t => t.id === receipt.taskId)
      const result = task && receipt.runId ? outcome(task, receipt.runId) : undefined
      const run = result?.run
      const delivery = run?.submission?.kind === 'formal' ? run.submission : undefined
      const doc = delivery?.versions.document
      const state = run?.completion ? '已完成' : delivery ? '已交付' : run?.submission?.kind === 'stage' ? '阶段稿'
        : run?.status === 'failed' ? '执行失败，未交付' : run?.status === 'interrupted' ? '已中断，未交付' : run?.status === 'stopped' ? '已停止'
        : run?.status === 'running' ? '推进中' : run ? '尚未交付' : undefined
      return <li key={receipt.start}>
        <strong>{receipt.scope}</strong>
        <span>{run && state ? <>
          {result?.interruption ? `${result.interruption}，${run.executor}接手` : run.executor} · {state}
        </> : receipt.message}</span>
        {task && <div>
          <a href={taskLink(task, run?.id)}>工作 #{task.id} ↗</a>
          {delivery && <a href={doc ? `#artifacts/${doc.artifactId}/${doc.versionId}` : taskLink(task, run?.id)}>打开结果 ↗</a>}
        </div>}
      </li>
    })}
  </ul>
}
