import { useState } from 'react'
import type { Task } from '../src/model.ts'
import { requirementVersions } from '../src/requirement-checks.ts'
import { deliveries, isStage } from '../src/delivery-facts.ts'
import { api, Modal } from './forms.tsx'
import { attempt, deliveryLabel, taskLink, time, transferFor } from './work.ts'

export function Completion({ task, reading, refresh }: { task: Task; reading?: string; refresh: () => Promise<void> }) {
  const [open, show] = useState(false)
  const done = task.completion
  if (!done || task.canceledAt) return null
  const selected = deliveries(task).find(r => r.id === reading && !isStage(r) && !r.rejectedAt)?.id ?? done.runId
  return <section className="sb-origin" aria-label="工作完成依据">
    <div><strong>已完成 · {time(done.completedAt)}</strong> · 不自动上线</div>
    <a href={taskLink(task, done.runId)}>{deliveryLabel(task, done.runId)} ↗</a>
    {' · '}负责人{task.runs.find(r => r.id === done.runId)?.executor}已核对整体结果
    <p>{done.conclusion}</p>
    {task.ownerAgentId && <>
      <div className="line">
        <span>起点：{deliveryLabel(task, selected)}</span>
        <button onClick={() => show(true)}>从选定版继续</button>
      </div>
      <p>先填写新要求，提交后才启动执行。保留原完成记录。</p>
    </>}
    {open && <Continue task={task} selected={selected} close={() => show(false)} refresh={refresh} />}
  </section>
}

function Continue({ task, selected, close, refresh }: { task: Task; selected: string; close: () => void; refresh: () => Promise<void> }) {
  const [snapshot] = useState(task)
  const [requestId] = useState(() => crypto.randomUUID())
  const [source, select] = useState(selected)
  const [busy, save] = useState(false)
  const [error, fail] = useState('')
  async function send(text: string) {
    save(true)
    try {
      const { id } = await api(`/tasks/${snapshot.id}/continue`, { requestId, runId: source, text,
        workRevision: snapshot.workRevision, versions: requirementVersions(snapshot.requirements ?? []),
        transferId: transferFor(snapshot)?.id, projectId: snapshot.projectId })
      location.hash = `#desk/${snapshot.id}/${id}`
      close()
      await refresh()
    } catch (e) { fail(String(e)); save(false) }
  }
  return <Modal title="从选定版继续" close={busy ? () => {} : close}>
    <form className="sb-editor" onSubmit={e => { e.preventDefault(); void send(String(new FormData(e.currentTarget).get('text'))) }}>
      <label>起点<select value={source} onChange={e => select(e.target.value)}>
        {deliveries(snapshot).filter(r => !isStage(r) && !r.rejectedAt).map(r => <option key={r.id} value={r.id}>
          {attempt(snapshot, r.id)}执行 · {r.executor} · {r.submission!.id.slice(0, 8)}</option>)}
      </select></label>
      <label>新要求<textarea required name="text" /></label>
      <p>提交后，{snapshot.owner}从所选交付继续执行。保留原完成记录，不恢复已撤销的安排，也不自动上线。</p>
      {error && <div role="alert">{error}</div>}
      <button className="primary" disabled={busy}>交给负责人继续</button>
    </form>
  </Modal>
}
