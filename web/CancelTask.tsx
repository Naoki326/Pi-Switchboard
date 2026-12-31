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
        <p>停止这项工作的执行和自动接续，移出待办。保留讨论、成果和执行记录，不会一并取消其他工作。</p>
        <p>归档和验收状态不变。之后可从{task.archivedAt ? '归档页' : '工作列表'}打开这项工作，点「重新开启」。重开不会自动执行。</p>
        {error && <div role="alert">{error}</div>}
        <footer className="line">
          <button type="button" data-initial-focus disabled={busy} onClick={close}>保留工作</button>
          <button className="danger" disabled={busy}>确认取消工作</button>
        </footer>
      </form>
    </Modal>}
  </>
}
