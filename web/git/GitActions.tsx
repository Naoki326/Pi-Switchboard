import { useEffect, useState } from 'react'
import { ArrowUp, FolderPlus, Trash2 } from 'lucide-react'
import type { Worktree } from '../../src/git-workbench.ts'
import { Modal } from '../forms.tsx'
import type { Workbench } from './useWorkbench.ts'

function NewTree({ d }: { d: Workbench }) {
  const { active, log, refs, trees } = d.snapshot!
  const [name, set] = useState('')
  const [path, edit] = useState('')
  const [start, select] = useState(d.view.id ?? active.head ?? '')
  const branch = name.trim()
  const dir = path || `${trees[0].path}-${branch.replaceAll('/', '-')}`
  const existing = refs.find(r => r.kind === 'local' && r.name === branch)
  const checkedOut = trees.find(t => t.branch === branch)
  const base = existing?.id ?? start
  return <form onSubmit={e => { e.preventDefault(); d.add(branch, dir, base) }}>
    <label>分支名<input data-initial-focus value={name} onChange={e => set(e.target.value)} placeholder="如 feat/search" list="git-local-branches"/></label>
    <datalist id="git-local-branches">{refs.filter(r => r.kind === 'local' && !trees.some(t => t.branch === r.name))
      .map(r => <option key={r.name}>{r.name}</option>)}</datalist>
    <label>{existing ? '使用已有分支' : '新分支起点'}<select disabled={!!existing} value={base} onChange={e => select(e.target.value)}>
      {!log.some(c => c.id === base) && <option value={base}>{base || '请选择起点'}</option>}
      {log.map(c => <option key={c.id} value={c.id}>{c.id.slice(0, 10)} · {c.title}</option>)}
    </select></label>
    <label>本地目录<input aria-label="本地目录" value={path} onChange={e => edit(e.target.value)} placeholder={dir}/></label>
    <p>{checkedOut ? `分支已检出到 ${checkedOut.path}` : '检出到独立目录，原工作树的暂存区和未提交改动保持不变。'}</p>
    <button className="primary" disabled={d.busy || !branch || !base || !!checkedOut}><FolderPlus/>创建并切换</button>
  </form>
}

function Push({ d }: { d: Workbench }) {
  const [target, set] = useState('')
  const [now, tick] = useState(Date.now)
  const { preview, busy } = d
  const { active, changes } = d.snapshot!
  useEffect(() => {
    if (!preview) return
    tick(Date.now())
    const clock = setInterval(() => tick(Date.now()), 1000)
    return () => clearInterval(clock)
  }, [preview])
  const remaining = preview ? Math.max(0, Math.ceil((preview.expires - now) / 1000)) : 0
  return <div className="git-publish">
    {preview ? <>
      <div className="sb-origin"><strong>实际目标</strong><p><bdi dir="ltr">{preview.url}</bdi></p>
        <p>本地 <bdi dir="ltr">{preview.source}</bdi> → 远端 <bdi dir="ltr">{preview.target}</bdi></p>
        <p>远端基线：{preview.base ?? '不存在，将新建分支'}</p><p>推送到：{preview.commit}</p></div>
      <strong>待推提交 · {preview.pending.length} 条</strong><pre>{preview.pending.join('\n')}</pre>
      <small>仅快进或新建分支。{remaining ? `预览在 ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')} 后失效` : '预览已失效'}</small>
    </> : <>
      <label>远端分支 · origin<input data-initial-focus aria-label="推送目标分支" value={target} disabled={busy} onChange={e => set(e.target.value)} placeholder={active.branch ?? '请切换到本地分支'}/></label>
      <div className="sb-origin"><bdi>{active.branch}</bdi> → origin/<bdi>{target || active.branch}</bdi><p>{active.head}</p></div>
      <p>只推送已提交内容{changes.length ? `，不含工作区的 ${changes.length} 个改动文件` : ''}。</p>
    </>}
    <footer>
      <button disabled={busy} onClick={d.dismiss}>取消</button>
      {!preview && <button disabled={busy} onClick={() => d.push(target, true)}>预览推送</button>}
      <button className="primary" disabled={busy} onClick={() => d.push(target, !!preview && !remaining)}><ArrowUp/>{preview && !remaining ? '重新预览' : '推送'}</button>
    </footer>
  </div>
}

function RemoveTree({ d, tree }: { d: Workbench; tree: Worktree }) {
  return <form onSubmit={e => { e.preventDefault(); d.remove(tree) }}>
    <code>{tree.path}</code>
    <p>{tree.branch ? `移除本地目录，保留 ${tree.branch} 分支和提交历史。` :
      `移除本地目录。当前为分离 HEAD（${tree.head}），未被其他引用保留的提交可能丢失。`}</p>
    {tree.changes ? <p>还有未提交改动，请先切换到该工作树处理。</p> : null}
    <footer><button type="button" onClick={d.dismiss} disabled={d.busy}>取消</button>
      <button className="danger" disabled={d.busy || tree.changes !== 0}><Trash2/>移除目录</button></footer>
  </form>
}

export function GitActions({ d }: { d: Workbench }) {
  const popup = d.popup
  if (!popup) return null
  const title = popup === 'new' ? '新建工作树' : popup === 'push' ? d.preview ? '推送预览' : '推送到 origin' : '移除工作树'
  return <Modal title={title} close={d.dismiss}>
    <div className="git-action" aria-busy={d.busy}>
      {d.error && <p role="alert">{d.error}</p>}
      {popup === 'new' ? <NewTree d={d}/> : popup === 'push' ? <Push d={d}/> : <RemoveTree d={d} tree={popup}/>}
    </div>
  </Modal>
}
