import { useState } from 'react'
import type { Project, ProjectResource, Task } from '../src/model.ts'
import { api, Modal } from './forms.tsx'
import { ProjectGit } from './ProjectGit.tsx'

export function ProjectResources({ project, tasks, refresh }: {
  project: Project; tasks: Task[]; refresh: () => Promise<void>
}) {
  const [open, show] = useState(false)
  const [choice, choose] = useState('')
  const resources = project.resources
  const selected = resources.length === 1 ? resources[0] : resources.find(r => `${r.id}:${r.revision}` === choice)
  return <div className="project-resources">
    <button onClick={() => show(true)}>项目资源</button>
    {!resources.length ? <small>未接入目录，仍可讨论和记录工作</small> : resources.length === 1 ?
      <small title={resources[0].path}>{resources[0].path}</small> :
      <select aria-label="Git 资源" value={choice} onChange={e => choose(e.target.value)}>
        <option value="">选择 Git 仓库</option>
        {resources.map(r => <option key={r.id} value={`${r.id}:${r.revision}`}>{r.path}</option>)}
      </select>}
    {selected && <ProjectGit key={`${selected.id}:${selected.revision}`} project={{ ...project, path: selected.path, resource: selected }}
      tasks={tasks.filter(t => t.projectId === project.id)} />}
    {open && <Resources project={project} refresh={refresh} close={() => show(false)} />}
  </div>
}

function Resources({ project, refresh, close }: { project: Project; refresh: () => Promise<void>; close: () => void }) {
  const [editing, edit] = useState<ProjectResource>()
  const [path, change] = useState('')
  const [error, fail] = useState('')
  const [busy, pending] = useState(false)
  function reset(resource?: ProjectResource) {
    edit(resource)
    change(resource?.path ?? '')
    fail('')
  }
  async function save(remove?: ProjectResource) {
    pending(true)
    const current = remove ?? editing
    try {
      await api(`/projects/${project.id}/resources`, { id: current?.id, revision: current?.revision,
        ...remove ? { remove: true } : { path } })
      await refresh()
      reset()
    } catch (e) { fail((e as Error).message) }
    finally { pending(false) }
  }
  return <Modal title="项目资源" close={close}>
    <form className="sb-editor" onSubmit={e => { e.preventDefault(); void save() }}>
      <fieldset disabled={busy}>
        <strong>{project.name}</strong>
        <small>只更改关联，不移动或删除本机文件。已启动的执行不会改用新目录。</small>
        {project.resources.map(r => <div key={r.id} className="resource-row">
          <bdi>{r.path}</bdi>
          <button type="button" onClick={() => reset(r)}>更换位置</button>
          <button type="button" aria-label={`移除 ${r.path}`} onClick={() => void save(r)}>移除</button>
        </div>)}
        <label>{editing ? '新的目录位置' : '资源目录'}<input required data-initial-focus placeholder="本机绝对路径"
          value={path} onChange={e => change(e.target.value)} /></label>
        {error && <div role="alert">{error}</div>}
        <div className="line">
          {editing && <button type="button" onClick={() => reset()}>取消更换</button>}
          <button className="primary">{editing ? '保存位置' : '接入目录'}</button>
        </div>
      </fieldset>
    </form>
  </Modal>
}
