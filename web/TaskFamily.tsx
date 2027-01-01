import { useState } from 'react'
import type { Desk, Task } from '../src/model.ts'
import { api, Modal } from './forms.tsx'
import { internalProgress } from './internal.ts'
import { Candidates } from './Candidates.tsx'
import { Overall } from './Overall.tsx'
import { attempt, deliveries, familyProgress, taskLink } from './work.ts'

export function TaskFamily({ desk, task, refresh }: { desk: Desk; task: Task; refresh: () => Promise<void> }) {
  const [creating, create] = useState(false)
  const [busy, saving] = useState(false)
  const [error, fail] = useState('')
  const children = desk.tasks.filter(other => other.projectId === task.projectId && other.parentTaskId === task.id)
  const project = desk.projects.find(p => p.id === task.projectId)
  const versions = creating && project ? desk.tasks.filter(t => t.projectId === project.id).flatMap(t =>
    deliveries(t).filter(r => r.revision && r.sourceProjectId === project.id && r.access === 'develop').map(r => ({
      start: { taskId: t.id, runId: r.id, tree: r.revision! }, label: `#${t.id} ${t.goal} · ${attempt(t, r.id)} · ${r.revision}`,
    }))) : []
  async function submit(data: FormData) {
    saving(true)
    try {
      await api(`/tasks/${task.id}/children`, {
        goal: data.get('goal'), criteria: data.get('criteria'), ownerAgentId: Number(data.get('owner')) || null,
        startFrom: versions.find(v => v.start.runId === data.get('start'))?.start,
        startCandidateId: task.candidates?.find(c => c.id === data.get('start'))?.id,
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
    {!!children.length && <>
      <h2>子任务 · {children.length}</h2>
      <small>{internalProgress(children)}</small>
    </>}
    {children.map(child => <a className="task-relative" key={child.id} href={taskLink(child)}>
      <strong>#{child.id} {child.goal}</strong>
      <small>{child.archivedAt && '已归档 · '}{child.owner} 负责 · {familyProgress(child, task)}</small>
      <small>{internalProgress([child])}</small>
    </a>)}
    {task.overall && task.projectId && <Candidates key={task.id} task={task} desk={desk} refresh={refresh} />}
    {task.overall && <Overall task={task} desk={desk} children={children} refresh={refresh} />}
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
        {project && <label>代码起点<select name="start">
          <option value="">执行时的项目副本</option>
          {task.candidates?.filter(c => c.tree && !c.historical).map(c => <option key={c.id} value={c.id}>整体候选 · {c.tree}</option>)}
          {versions.map(v => <option key={v.start.runId} value={v.start.runId}>{v.label}</option>)}
        </select></label>}
        {error && <div role="alert">{error}</div>}
        <button className="primary" disabled={busy}>创建子任务</button>
      </form>
    </Modal>}
  </div>
}
