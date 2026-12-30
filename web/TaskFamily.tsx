import { useState } from 'react'
import type { Desk, Task } from '../src/model.ts'
import { api, Modal } from './forms.tsx'
import { Overall } from './Overall.tsx'
import { familyProgress, taskLink } from './work.ts'

export function TaskFamily({ desk, task, refresh }: { desk: Desk; task: Task; refresh: () => Promise<void> }) {
  const [creating, create] = useState(false)
  const [busy, saving] = useState(false)
  const [error, fail] = useState('')
  const children = desk.tasks.filter(other => other.projectId === task.projectId && other.parentTaskId === task.id)
  async function submit(data: FormData) {
    saving(true)
    try {
      await api(`/tasks/${task.id}/children`, {
        goal: data.get('goal'), criteria: data.get('criteria'), ownerAgentId: Number(data.get('owner')) || null,
      })
      await refresh()
      create(false)
    } catch (e) {
      fail(String(e))
    } finally {
      saving(false)
    }
  }
  return <div className="task-family">
    {!!children.length && <h2>子任务 · {children.length}</h2>}
    {children.map(child => <a className="task-relative" key={child.id} href={taskLink(child)}>
      <strong>#{child.id} {child.goal}</strong>
      <small>{child.archivedAt && '已归档 · '}{child.owner} 负责 · {familyProgress(child, task)}</small>
    </a>)}
    {task.overall && <Overall task={task} children={children} refresh={refresh} />}
    <button onClick={() => { fail(''); create(true) }}>新建子任务</button>
    {creating && <Modal title="新建子任务" close={() => create(false)}>
      <form className="sb-editor" onSubmit={e => { e.preventDefault(); void submit(new FormData(e.currentTarget)) }}>
        <small>父任务 · #{task.id} {task.goal}。只建档，不启动执行。</small>
        <label>目标<textarea name="goal" data-initial-focus required /></label>
        <label>负责人<select name="owner">
          <option value="">我</option>
          {desk.agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select></label>
        <label>核对条件<textarea name="criteria" /></label>
        {error && <div role="alert">{error}</div>}
        <button className="primary" disabled={busy}>创建子任务</button>
      </form>
    </Modal>}
  </div>
}
