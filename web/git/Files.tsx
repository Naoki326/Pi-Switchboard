import { useMemo, useState, type CSSProperties, type ReactElement } from 'react'
import {
  ArrowLeft, Check, ChevronRight, ChevronsDownUp, ChevronsUpDown, FileCode2, Files,
  FileText, Folder, FolderOpen, Minus, Plus,
} from 'lucide-react'
import type { GitFile, GitGroup, GitPatch } from '../../src/git-workbench.ts'
import { alignLines, parsePatch, type PatchLine } from './patch.ts'
import type { Stats } from './useWorkbench.ts'
import './files.css'

type Actions = { stage: (files: GitFile[], undo: boolean) => void; busy: boolean }
const titles = { unstaged: '未暂存', staged: '已暂存', untracked: '未跟踪', history: '本次变更' }
const conflicts = new Set(['U', 'DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])

function StageButton({ files, scope, stage, busy }: Actions & {
  files: GitFile[]; scope: 'group' | 'file' | 'patch' | { directory: string }
}) {
  const { group, path } = files[0]
  if (group === 'history') return null
  const targets = files.filter(file => !conflicts.has(file.status))
  if (!targets.length) return null
  const undo = group === 'staged'
  const action = undo ? '撤销暂存' : '暂存'
  const skip = targets.length < files.length
  if (scope === 'group') {
    const text = skip ? `${action}其余 ${targets.length}` : undo ? '全部撤销' : group === 'untracked' ? '暂存新增' : '全部暂存'
    return <button className="group-action" disabled={busy} onClick={() => stage(targets, undo)}
      title={`${titles[group]}：${action} ${targets.length} 个文件${skip ? '（不含冲突）' : ''}`}>{text}</button>
  }
  const target = typeof scope === 'object' ? `目录 ${scope.directory}` : ` ${path}`
  const title = action + target + (skip ? '（不含冲突）' : '')
  return <button className={scope === 'patch' ? 'patch-action' : 'file-action'} title={title}
    aria-label={scope === 'patch' ? undefined : title}
    disabled={busy} onClick={() => stage(targets, undo)}>
    {undo ? <Minus/> : <Plus/>}{scope === 'patch' && (undo ? '撤销暂存' : '暂存文件')}
  </button>
}

type Entry = { key: string; name: string; path: string; files: GitFile[]; children?: Entry[] }

function fileTree(files: GitFile[], history: boolean) {
  const grouped = Map.groupBy(files, file => file.group)
  const staged = new Set(grouped.get('staged')?.map(file => file.path))
  const partial = new Set(grouped.get('unstaged')?.filter(file => staged.has(file.path)).map(file => file.path))
  const folders: string[] = []
  function entry(group: GitGroup, path: string, name: string, rows: GitFile[]): Entry {
    const key = `${group}:${path}`
    const node: Entry = { key, path, name, files: rows }
    // Keep the slash in directory keys: a revision can replace a file with a directory.
    if (path === rows[0].path) return node
    if (path) folders.push(key)
    const children = Map.groupBy(rows, file => {
      const slash = file.path.indexOf('/', path.length)
      return slash < 0 ? file.path : file.path.slice(0, slash + 1)
    })
    node.children = Array.from(children, ([child, items]) =>
      entry(group, child, child.slice(path.length).replace(/\/$/, ''), items))
    return node
  }
  const order: GitGroup[] = history ? ['history'] : ['unstaged', 'staged', 'untracked']
  const groups = order.flatMap(group => {
    const rows = grouped.get(group)
    return rows ? [entry(group, '', titles[group], rows)] : []
  })
  return { groups, folders, partial }
}

export function FileTree({ files, selected, select, stage, busy, history, stats, toggleStats }: Actions & {
  stats?: Stats; toggleStats: () => void
  files: GitFile[]; selected: GitFile | null; select: (file: GitFile) => void; history: boolean
}) {
  const { groups, folders, partial } = useMemo(() => fileTree(files, history), [files, history])
  const totals = useMemo(() => new Map(stats && [...stats.staged.map(row => ['staged:' + row.path, row] as const),
    ...stats.unstaged.map(row => ['unstaged:' + row.path, row] as const)]), [stats])
  const [closed, setClosed] = useState(new Set<string>())
  const collapsed = folders.every(key => closed.has(key))
  function toggle(key: string) {
    const next = new Set(closed)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    setClosed(next)
  }
  function render({ key, name, path, files: rows, children }: Entry, depth: number): ReactElement {
    const indent = { paddingLeft: `min(${10 + 14 * Math.max(depth - 1, 0)}px, 32%)` }
    if (children) {
      const open = !closed.has(key)
      return <div key={key}>
        <div className={path ? 'file-folder' : 'file-group'}>
          <button className="file-pick" style={indent} aria-expanded={open} title={path || name} onClick={() => toggle(key)}>
            <ChevronRight/>{path && (open ? <FolderOpen/> : <Folder/>)}
            <span>{name}</span><small>{rows.length}</small>
          </button>
          {!history && <StageButton scope={path ? { directory: path.slice(0, -1) } : 'group'}
            files={rows} busy={busy} stage={stage}/>}
        </div>
        {open && children.map(child => render(child, depth + 1))}
      </div>
    }
    const file = rows[0]
    const active = selected?.group === file.group && selected.path === path
    const stat = totals.get(key)
    const conflict = conflicts.has(file.status)
    const both = !history && !conflict && partial.has(path)
    return <div className="file-row" data-selected={active} key={key}>
      <button className="file-pick" style={indent} aria-pressed={active} title={path + (both ? ' · 部分暂存' : '')}
        disabled={busy} onClick={() => select(file)}>
        {name.endsWith('.md') ? <FileText/> : <FileCode2/>}<span>{name}</span>
        {stat && <small className="file-stat">{stat.added === '-' ? '二进制' : '+' + stat.added + ' −' + stat.deleted}</small>}
        {both && <i role="img" title="部分暂存" aria-label="部分暂存"/>}
        <b data-status={conflict ? 'U' : file.status}>{conflict ? '冲突' : file.status}</b>
      </button>
      {!history && <StageButton scope="file" files={rows} busy={busy} stage={stage}/>}
    </div>
  }
  return <div className="git-files">
    <div className="files-bar">
      <Files/><strong>{history ? '变更文件' : '工作区'}</strong>
      {partial.size > 0 && <small><i/>部分暂存</small>}
      {!history && <button className="file-action" aria-label="差异统计" title="差异统计" aria-pressed={!!stats} disabled={busy} onClick={toggleStats}>±</button>}
      {!!folders.length && <button className="file-action" title={collapsed ? '展开目录' : '折叠目录'}
        aria-label={collapsed ? '展开目录' : '折叠目录'} onClick={() => setClosed(new Set(collapsed ? [] : folders))}>
        {collapsed ? <ChevronsUpDown/> : <ChevronsDownUp/>}
      </button>}
    </div>
    <div className="files-scroll">
      {!files.length && <div className="files-empty">
        {busy ? '正在读取文件…' : <><Check/>{history ? '没有变更文件' : '工作区干净'}</>}
      </div>}
      {groups.map(group => render(group, 0))}
    </div>
  </div>
}

function CodeLine({ line, side }: { line?: PatchLine; side?: 'left' | 'right' }) {
  if (!line) return <div/>
  return <div className="patch-line" data-op={line.op}>
    {side !== 'right' && <span>{line.before}</span>}
    {side !== 'left' && <span>{line.after}</span>}
    <b>{line.op}</b><code>{line.text}{line.note && <small>{line.note}</small>}</code>
  </div>
}

export function Patch({ file, patch, busy, stage, back, label }: Actions & {
  file: GitFile | null; patch: GitPatch | null; back: () => void; label: string
}) {
  const [split, setSplit] = useState(false)
  const diff = useMemo(() => patch && !patch.binary ? parsePatch(patch.patch) : null, [patch])
  return <div className="git-patch">
    <div className="patch-bar">
      <button className="patch-back" onClick={back}><ArrowLeft/>文件</button>
      <strong title={file?.path}>{file?.path || '文件差异'}</strong>
      {file && diff && diff.hunks.length > 0 && <>
        <span>+{diff.added}</span><span>−{diff.deleted}</span>
        <button className="patch-mode" onClick={() => setSplit(!split)}>{split ? '行内' : '并排'}</button>
      </>}
    </div>
    {file && <div className="patch-info">
      <span>{label}</span>
      {patch?.masked && <small>疑似凭据已遮盖</small>}
      {conflicts.has(file.status) && <small>冲突</small>}
      <StageButton scope="patch" files={[file]} busy={busy} stage={stage}/>
    </div>}
    <div className="patch-scroll" key={`${file?.group}:${file?.path}:${label}`}>
      {!file ? <div className="patch-empty">选择文件查看差异</div>
        : !patch ? <div className="patch-empty" role="status">{busy ? '正在读取差异…' : '差异尚未就绪'}</div>
        : patch.binary ? <div className="patch-empty">二进制文件，无法显示文本差异</div>
        : diff && <div style={{ '--digits': diff.digits } as CSSProperties}>
          {diff.metadata.length > 0 && <div className="patch-meta">{diff.metadata.join('\n')}</div>}
          {!diff.hunks.length && <div className="patch-empty">没有文本差异</div>}
          {diff.hunks.map(({ header, lines }, i) => <div key={i}>
            <div className="patch-hunk">{header}</div>
            {split ? alignLines(lines).map(([left, right], j) => <div className="patch-pair" key={j}>
              <CodeLine line={left} side="left"/><CodeLine line={right} side="right"/>
            </div>) : lines.map((line, j) => <CodeLine key={j} line={line}/>)}
          </div>)}
        </div>}
    </div>
  </div>
}
