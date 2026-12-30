import { useState } from 'react'
import { Ban } from 'lucide-react'
import type { Task } from '../src/model.ts'
import { canCancelTask, cancellationTarget } from '../src/task-state.ts'
import { api, Modal } from './forms.tsx'

export function CancelTask({ task, refresh }: { task: Task; refresh: () => Promise<void> }) {
  const [target, select] = useState<ReturnType<typeof cancellationTarget>>()
  const [busy, saving] = useState(false)
  const [error, fail] = useState('')
  function close() {
    if (!busy) { select(undefined); fail('') }
  }
  async function confirm() {
    if (!target || busy) return
    saving(true)
    try {
      await api(`/tasks/${task.id}/cancel`, target)
      await refresh()
      select(undefined)
    } catch (e) { fail(String(e)) }
    finally { saving(false) }
  }
  if (!canCancelTask(task)) return null
  return <>
    <button type="button" className="cancel-task" onClick={() => select(cancellationTarget(task))}><Ban />取消工作</button>
    {target && <Modal title="取消工作？" close={close}>
      <form onSubmit={e => { e.preventDefault(); void confirm() }}>
        <strong>#{task.id} · {task.goal}</strong>
        <p>不再推进这个目标，工作会从待办中移除。讨论、成果和执行记录都会保留。</p>
        <p>取消不会改变归档或验收状态。之后可在{task.archivedAt ? '归档页' : '工作列表'}的「已取消」分组重新开启。</p>
        {error && <div role="alert">{error}</div>}
        <footer className="line">
          <button type="button" data-initial-focus disabled={busy} onClick={close}>保留工作</button>
          <button className="danger" disabled={busy}>确认取消工作</button>
        </footer>
      </form>
    </Modal>}
  </>
}
