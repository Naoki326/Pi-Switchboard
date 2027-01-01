import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowDown, ArrowLeft, ArrowUp, Check, ChevronDown, ChevronRight, Cloud, CloudDownload, FileDiff,
  Files, FolderGit2, GitBranch, GitCommitHorizontal, GitMerge, History, Layers, Plus, RefreshCw,
  Search, Tag, Trash2, Users, X,
} from 'lucide-react'
import type { Project, ProjectResource, Task } from '../src/model.ts'
import { taskLink } from './work.ts'
import { GitActions } from './git/GitActions.tsx'
import { CommitGraph } from './git/CommitGraph.tsx'
import { FileTree, Patch } from './git/Files.tsx'
import { useWorkbench, type Workbench } from './git/useWorkbench.ts'
import './git/workbench.css'

type Props = { project: Project & { path: string; resource: ProjectResource }; tasks: Task[] }

export function ProjectGit({ project, tasks }: Props) {
  const [open, show] = useState(false)
  return <>
    <button className="quiet end" onClick={() => show(true)}><GitBranch/>Git</button>
    {open && createPortal(<Repository key={project.id} project={project} tasks={tasks.map(t => {
      const matches = (r: Task['runs'][number]) => r.resourceId === project.resource.id && r.resourceRevision === project.resource.revision
      return { ...t, runs: t.runs.filter(matches), reviews: t.reviews.filter(matches) }
    })} close={() => show(false)}/>, document.body)}
  </>
}

function Sidebar({ d, tasks, hide }: { d: Workbench; tasks: Task[]; hide: () => void }) {
  const { trees, active, refs } = d.snapshot!
  const copies = tasks.flatMap(task => [...task.runs, ...task.reviews].filter(run => run.access === 'develop' && run.cwd === trees[0].path &&
    (run.revision || run.status === 'running')).map(run => ({ task, run })))
  return <aside className="gb-sidebar">
    <div className="gb-bar"><FolderGit2/><strong>本机工作树</strong><small>{trees.length}</small><span/>
      <button title="新建工作树" aria-label="新建工作树" className="gb-icon" disabled={!active.head && !d.view.id} onClick={() => { hide(); d.open('new') }}><Plus/></button></div>
    <div className="gb-trees">{trees.map((tree, i) => {
      const current = tree.path === active.path
      return <div className="gb-tree" data-current={current} key={tree.path}>
        <button onClick={() => { hide(); d.switchTree(tree.path) }} disabled={tree.unavailable} aria-label={'切换工作树 ' + (tree.branch ?? tree.path)} title={tree.path}>
          <span><GitBranch/><b>{tree.branch ?? '分离 HEAD'}</b>{i === 0 && <em>主库</em>}{current && <Check/>}</span>
          <code>{tree.path}</code>
          <span><small data-clean={tree.changes === 0}>{tree.unavailable ? '不可用' : tree.changes === null ? '未核对' : tree.changes ? `${tree.changes} 个改动` : '干净'}{tree.locked && ' · 已锁定'}</small>
            <code>{tree.head?.slice(0, 8) ?? '尚无提交'}</code></span>
        </button>
        {!current && i !== 0 && !tree.locked && !tree.unavailable && tree.head && <button className="gb-icon gb-trash" aria-label={'移除工作树 ' + (tree.branch ?? tree.path)} title="移除工作树" onClick={() => d.open(tree)}><Trash2/></button>}
      </div>
    })}</div>
    <details open><summary><ChevronRight/><Users/>Agent 独立副本<small>{copies.length}</small></summary>
      <p>随任务管理，不属于本机工作树。</p>
      {copies.map(({ task, run }) => <button key={run.id} title={task.goal + ' · ' + run.startedAt} aria-pressed={d.view.copy?.run.id === run.id}
        onClick={() => { hide(); d.inspectCopy({ task, run }) }}>
        <span>{run.executor} · #{task.id}</span><small>{run.status === 'running' ? '开发中' : run.deliveryCommit ? '交付' : '快照'} {run.revision?.slice(0, 7)}</small>
      </button>)}
    </details>
    {([['local', GitBranch, '本地分支'], ['remote', Cloud, '远端分支'], ['tag', Tag, '标签']] as const).map(([kind, Icon, name]) => {
      const list = refs.filter(ref => ref.kind === kind)
      return <details key={kind} open={kind === 'local'}><summary><ChevronRight/><Icon/>{name}<small>{list.length}</small></summary>
        {list.map(ref => <button key={ref.name} title={'定位到 ' + ref.id} aria-pressed={ref.id === d.view.id} onClick={() => { hide(); d.inspect(ref.id) }}>
          <code>{ref.name}</code>{kind === 'local' && ref.name === active.branch && <em>HEAD</em>}
        </button>)}
      </details>
    })}
  </aside>
}

function Details({ d, close }: { d: Workbench; close: () => void }) {
  const { view, snapshot } = d
  const c = snapshot!.log.find(item => item.id === view.id), copy = view.copy
  if (!c && !copy) {
    const count = view.files.filter(f => f.group === 'staged').length
    return <form className="gb-compose" onSubmit={e => { e.preventDefault(); d.commit() }}>
      <textarea aria-label="提交说明" maxLength={2000} value={d.draft} onChange={e => d.describe(e.target.value)} placeholder="说明本次修改…"/>
      <button className="primary" disabled={d.busy || !count || !d.draft.trim() || !snapshot!.active.branch}><GitCommitHorizontal/>提交暂存区 · {count}</button>
    </form>
  }
  return <div className="gb-details">
    {copy ? <>
      <h3>#{copy.task.id} · {copy.task.goal}</h3><p>{copy.run.executor} · {copy.run.revision ? `独立副本 ${copy.run.revision}` : '执行中，暂无固定差异'}</p>
      {copy.run.deliveryCommit && <p>私有交付提交 · <code>{copy.run.deliveryCommit}</code></p>}
      <a href={taskLink(copy.task, copy.run.parentRunId ?? copy.run.id)} onClick={close}>查看原工作与执行</a>
    </> : c && <>
      <h3>{c.title}</h3><p>{c.author} · {new Date(c.date).toLocaleString()}</p><code>{c.id}</code>
      <div>{c.parents.length > 1 ? <GitMerge/> : <GitCommitHorizontal/>}{c.parents.length ? '父提交' : '初始提交'}
        {c.parents.map(id => <button key={id} title={id} onClick={() => d.inspect(id)}>{id.slice(0, 8)}</button>)}
        {c.parents.length > 1 && <small>对比第一父提交</small>}
      </div>
      <button onClick={() => d.open('new')}><Plus/>从此提交新建工作树</button>
    </>}
  </div>
}

function Inspector({ d, close }: { d: Workbench; close: () => void }) {
  const { active, changes } = d.snapshot!
  const { id, copy, files } = d.view
  const heading = id ? id.slice(0, 10) : copy && `${copy.run.executor} · #${copy.task.id}`
  const label = id ? `提交 ${id.slice(0, 8)}` : copy ? '副本起点 → 固定快照' :
    d.file?.group === 'staged' ? 'HEAD → 暂存区' : d.file?.group === 'untracked' ? '新文件 → 工作区' : '暂存区 → 工作区'
  return <div className="gb-inspector" data-history={!!heading}>
    <div className="gb-scope">
      {heading ? <><button onClick={() => d.inspect(null)}><ArrowLeft/>回到工作区</button><strong>{heading}</strong><em>只读</em></> :
        <><Layers/><strong>{active.branch ?? '分离 HEAD'}</strong><code title={active.path}>{active.path}</code><small>{changes.length} 个变更文件</small></>}
    </div>
    <FileTree stats={d.stats} toggleStats={d.toggleStats} files={files} selected={d.file} select={d.select} stage={d.stage} busy={d.busy} history={!!heading}/>
    <Patch file={d.file} patch={d.patch} busy={d.busy} stage={d.stage} back={() => d.show('work')} label={label}/>
    <Details d={d} close={close}/>
  </div>
}

function Repository({ project, tasks, close }: Props & { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const d = useWorkbench(project)
  const [sidebar, side] = useState(false)
  const [remote, menu] = useState(false)
  const [query, search] = useState('')
  const { snapshot, busy } = d
  const active = snapshot?.active
  useLayoutEffect(() => {
    const el = dialog.current!, trigger = document.activeElement
    el.showModal()
    return () => { el.close(); if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true }) }
  }, [])
  const term = query.trim().toLowerCase()
  const matches = snapshot?.log.filter(c => [c.id, c.title, c.author].some(value => value.toLowerCase().includes(term)))
  const refs = snapshot?.refs.filter(r => r.name.toLowerCase().includes(term))
  function dismiss() {
    if (query) search('')
    else if (remote) menu(false)
    else if (sidebar) side(false)
    else if (!busy) close()
  }
  return <dialog ref={dialog} className="git-bench" aria-label={'Git · ' + project.name} onCancel={e => { e.preventDefault(); dismiss() }}
    data-page={d.page} data-sidebar={sidebar} aria-busy={busy}>
    <div className="gb-top">
      <b title={project.name}>{project.name}</b><span className="gb-title">/　Git 工作台</span>
      <button className="gb-current" aria-label="工作树与引用" onClick={() => { side(!sidebar); menu(false) }} disabled={!active}>
        <GitBranch/><span>工作树</span><code>{active?.branch ?? (active ? '分离 HEAD' : '—')}</code><ChevronDown/></button>
      <div className="gb-search"><Search/><input aria-label="查找提交或引用" placeholder="搜索已加载提交、分支或标签" value={query} onChange={e => search(e.target.value)}/>
        {term && <div>{!matches?.length && !refs?.length && <p>已加载的历史中没有匹配项</p>}
          {[...refs ?? [], ...matches ?? []].map((item, i) => <button disabled={busy} key={i} onClick={() => { search(''); d.inspect(item.id) }}>
            <code>{item.id.slice(0, 8)}</code>{'name' in item ? item.name : item.title}</button>)}
        </div>}
      </div>
      <button className="gb-icon gb-cloud" aria-label="远端操作" onClick={() => { menu(!remote); side(false) }}><Cloud/></button>
      <div className="gb-sync" data-open={remote}>
        <button disabled={busy || !active?.branch} onClick={() => { menu(false); d.sync('fetch') }}><CloudDownload/>抓取</button>
        <button disabled={busy || !active?.branch} title="更新本机工作区，仅快进合入 origin 同名分支" onClick={() => { menu(false); d.sync('pull') }}><ArrowDown/>仅快进拉取</button>
        <button className="primary" disabled={busy || !active?.head || !active.branch} onClick={() => { menu(false); d.open('push') }}><ArrowUp/>推送</button>
      </div>
      <button className="gb-icon" aria-label="刷新工作区" title="刷新工作区" onClick={d.refresh} disabled={busy}><RefreshCw/></button>
      <button className="gb-icon" aria-label="关闭 Git" title="关闭 Git" disabled={busy} onClick={close}><X/></button>
    </div>
    {snapshot ? <div className="gb-main" inert={busy}>
      {sidebar && <button className="gb-shade" aria-label="收起工作树" onClick={() => side(false)}/>}
      <Sidebar d={d} tasks={tasks} hide={() => side(false)}/>
      <CommitGraph snapshot={snapshot} selected={d.view.id ?? d.view.copy?.run.id ?? null} select={d.inspect} more={d.more} busy={busy}/>
      <Inspector d={d} close={close}/>
    </div> : <div className="gb-empty">{busy ? '正在读取本机仓库…' : <button onClick={d.refresh}>重新读取本机仓库</button>}</div>}
    <div className="gb-footer">
      {!d.popup && d.error ? <div role="alert">{d.error}</div> : <div role="status">{busy ? '正在处理…' : d.receipt || '直接操作本机仓库 · 提交不会自动推送或上线'}</div>}
      {!busy && (d.error || d.receipt) && <button className="gb-icon" aria-label="收起回执" onClick={() => { d.fail(''); d.report('') }}><X/></button>}
    </div>
    {snapshot && <nav className="gb-nav">{([['work', Files, '工作区'], ['graph', History, '提交树'], ['diff', FileDiff, '差异']] as const).map(([key, Icon, name]) =>
      <button key={key} disabled={busy} aria-pressed={d.page === key} onClick={() => { if (key === 'work' && (d.view.id || d.view.copy)) d.inspect(null); else d.show(key) }}><Icon/>{name}</button>)}</nav>}
    {d.popup && createPortal(<GitActions d={d}/>, document.body)}
  </dialog>
}
