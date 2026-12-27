import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Archive, ArchiveRestore, ListTodo, Plus, Waypoints, X } from 'lucide-react'
import type { Task } from '../src/model.ts'
import './app.css'

import { History, taskState, time } from './history.tsx'
const code = (id: number) => 'T-' + String(id).padStart(3, '0')
const selection = () => location.hash.slice(1)

function App() {
  const [tasks, setTasks] = useState<Task[]>([])
  const [selected, select] = useState(selection)
  const [error, setError] = useState('')
  const [offline, setOffline] = useState(false)
  const revision = useRef(0)
  const [busy, setBusy] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const current = tasks.find(t => String(t.id) === selected)
  const archived = selected === 'archive' || !!current?.archivedAt
  const list = tasks.filter(t => !!t.archivedAt === archived)
  const task = current ?? list[0]

  async function refresh() {
    const version = ++revision.current
    try {
      const response = await fetch('/api/tasks')
      if (!response.ok) throw Error('读取任务失败')
      const data = await response.json()
      if (version === revision.current) {
        setTasks(data)
        setOffline(false)
      }
    } catch { setOffline(true) }
  }
  useEffect(() => {
    const navigate = () => select(selection())
    window.addEventListener('hashchange', navigate)
    void refresh()
    return () => window.removeEventListener('hashchange', navigate)
  }, [])

  const running = tasks.some(t => t.runs.some(r => r.status === 'running'))
  useEffect(() => {
    const timer = setInterval(refresh, running ? 400 : 5000)
    return () => clearInterval(timer)
  }, [running])

  async function submit(path: string, data: object, done?: (id: number) => void) {
    setBusy(true)
    setError('')
    try {
      const response = await fetch('/api' + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
      })
      if (!response.ok) throw Error(await response.text())
      const result = await response.json()
      await refresh()
      done?.(result.id)
    } catch (e) { setError(e instanceof Error ? e.message : '操作失败') }
    finally { setBusy(false) }
  }

  return <>
    <header><Waypoints size={23} /><strong>Pi Switchboard</strong><span>工作台</span>
      <small>本地工作区 · 模拟模型</small><b className="avatar">我</b>
    </header>
    <div className="layout">
      <aside>
        <button className="primary create" onClick={() => dialog.current?.showModal()}><Plus />新建任务</button>
        <nav>{[false, true].map(value =>
          <a key={String(value)} className={archived === value ? 'on' : ''} href={value ? '#archive' : '#tasks'}>
            {value ? <Archive /> : <ListTodo />}{value ? '归档' : '任务'} <small>{tasks.filter(t => !!t.archivedAt === value).length}</small>
          </a>)}</nav>
        {list.map(t => <a className={'item ' + (t === task ? 'active' : '')} key={t.id} href={'#' + t.id}>
          <span className="row"><code>{code(t.id)}</code><small>{taskState(t)}</small></span>
          <strong>{t.goal}</strong>
        </a>)}
        {!list.length && <p className="hint">暂无{archived ? '归档' : ''}任务</p>}
      </aside>
      <main>
        {offline && <div role="alert">无法连接本地服务，正在重新连接</div>}
        {error && <div role="alert">{error}</div>}
        {task ? <article key={task.id}>
          <div className="row top"><code>{code(task.id)}</code><small className="badge">{taskState(task)}</small>
            {task.archivedAt && <small>已归档</small>}
            <button disabled={busy} onClick={() => submit('/tasks/' + task.id + '/archive',
              { archived: !archived }, () => location.hash = String(task.id))}>
              {archived ? <ArchiveRestore /> : <Archive />}{archived ? '移出归档' : '归档任务'}
            </button>
          </div>
          <h1>{task.goal}</h1>
          <div className="row meta">负责人 <b className="avatar">{task.owner}</b>
            <span>{task.creator} 创建于 {time(task.createdAt)}</span></div>
          <History task={task} busy={busy} submit={submit} />
        </article> : <div className="empty"><ListTodo size={32}/><h2>{archived ? '没有已归档的任务' : '从一个工作目标开始'}</h2>
          {!archived && <p>点击「新建任务」记录目标，创建时不会调用模型。</p>}</div>}
      </main>
    </div>
    <dialog ref={dialog}>
      <form onSubmit={event => {
        event.preventDefault()
        const form = event.currentTarget
        void submit('/tasks', { goal: new FormData(form).get('goal') }, id => {
          location.hash = String(id)
          dialog.current?.close()
          form.reset()
        })
      }}>
        <div className="row"><h2>新建任务</h2><button type="button" aria-label="关闭" onClick={() => dialog.current?.close()}><X /></button></div>
        <label>工作目标<textarea name="goal" autoFocus required placeholder="例如，比较两种导出方案" /></label>
        {error && <div role="alert">{error}</div>}
        <div className="row"><small>你是负责人。创建时不调用模型。</small>
          <button className="primary" disabled={busy}>创建任务</button></div>
      </form>
    </dialog>
  </>
}

createRoot(document.getElementById('root')!).render(<App />)
