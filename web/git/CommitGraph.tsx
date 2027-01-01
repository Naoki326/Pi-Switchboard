import { memo, useEffectEvent, useLayoutEffect, useMemo, useRef } from 'react'
import { Cloud, FolderGit2, GitBranch, GitMerge, History, Tag } from 'lucide-react'
import type { GitSnapshot } from '../../src/git-workbench.ts'
import { layoutLanes, type LaneRow } from './lanes.ts'
import './graph.css'

const icons = { local: GitBranch, remote: Cloud, tag: Tag }
const colors = ['var(--accent)', 'var(--green)', 'var(--gg-gold)', 'var(--gg-slate)', 'var(--red)']
const ink = (slot: number) => colors[slot % colors.length]

function tracks(count: number) {
  const pitch = Math.max(12, Math.min(20, Math.floor(72 / count)))
  // Grow around the first-parent line, alternating left and right.
  const x = (slot: number) => 15 + pitch * (Math.floor(count / 2) + (slot % 2 ? -(slot + 1) / 2 : slot / 2))
  return { width: 30 + pitch * (count - 1), x }
}

const Rails = memo(function Rails({ row, grid, head, last }: {
  row: LaneRow; grid: ReturnType<typeof tracks>; head: boolean; last: boolean
}) {
  const { x } = grid
  const center = x(row.lane)
  const edge = (slot: number, direction: number) => {
    const end = x(slot)
    const bend = slot !== row.lane
    const dy = direction * 27
    return <g key={slot} stroke={ink(slot)}>
      {bend && <path d={`M${center} 0 C${center} ${dy * .65} ${end} ${dy * .35} ${end} ${dy}`} />}
      <line x1={end} x2={end} y1={bend ? dy : 0} y2={direction < 0 ? '-50%' : '50%'} />
    </g>
  }
  return <svg className="gg-rails" aria-hidden="true" data-last={last} fill="none" strokeWidth="2.3">
    {row.through.map(slot => <line key={slot} x1={x(slot)} x2={x(slot)} y2="100%" stroke={ink(slot)} />)}
    <g style={{ transform: 'translateY(50%)' }}>
      {row.incoming.map(slot => edge(slot, -1))}
      {row.outgoing.map(slot => edge(slot, 1))}
      <circle cx={center} r={head ? 9.5 : 7} fill="var(--gg-paper)" />
      <circle cx={center} r={head ? 8 : 5} fill={ink(row.lane)} />
      {(head || row.outgoing.length > 1) && <circle cx={center} r={head ? 5.5 : 2.5} fill="var(--gg-paper)" />}
      {head && <circle cx={center} r="3" fill={ink(row.lane)} />}
    </g>
  </svg>
})

export function CommitGraph({ snapshot, selected, select, more, busy }: {
  snapshot: GitSnapshot; selected: string | null; select: (id: string | null) => void; more: () => void; busy: boolean
}) {
  const { active, log, refs, changes } = snapshot
  const { rows, count } = useMemo(() => layoutLanes(log), [log])
  const grid = useMemo(() => tracks(count), [count])
  const labels = useMemo(() => Map.groupBy(refs, ref => ref.id), [refs])
  const year = new Date().getFullYear() + '-'
  const shortDate = (date: string) => date.startsWith(year) ? date.slice(5, 16).replace('T', ' ') : date.slice(0, 10)

  const scroll = useRef<HTMLDivElement>(null)
  const current = useRef<HTMLButtonElement>(null)
  const index = log.findIndex(c => c.id === selected)
  const reveal = useEffectEvent(() => {
    const list = scroll.current!
    const nodeX = grid.x(rows[index]?.lane ?? 0)
    const visible = grid.width - (list.scrollWidth - list.clientWidth)
    if (nodeX < list.scrollLeft + 10 || nodeX > list.scrollLeft + visible - 10) {
      list.scrollLeft = nodeX - visible / 2
    }
    const row = current.current
    if (!row) return
    const top = row.offsetTop
    const bottom = top + row.offsetHeight
    if (top < list.scrollTop) list.scrollTop = top
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = Math.min(top, bottom - list.clientHeight)
  })
  // Reopen hidden mobile panes at the selection, but don't jump back when a page adds lanes.
  useLayoutEffect(() => {
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(scroll.current!.parentElement!)
    return () => observer.disconnect()
  }, [selected, index, active.path])

  const branch = active.branch ?? active.head?.slice(0, 7) ?? '未提交'
  return <div className="git-graph">
    <div className="gg-header"><History /><strong>提交树</strong><small>{snapshot.focus ? `从 ${snapshot.focus.slice(0, 7)} 起` : '全部分支'} · {log.length}{snapshot.more && '+'} 条提交</small></div>
    <button type="button" className="gg-work" aria-pressed={selected === null} onClick={() => select(null)}>
      <FolderGit2 /><b>工作区</b><code>WIP</code>
      <span>{changes.length ? `${changes.length} 个文件有改动` : '没有改动'}</span>
      <code title={`${branch} · ${active.path}`}>{branch}</code>
    </button>
    <div className="gg-scroll" ref={scroll}>
      {log.map((commit, i) => {
        const { id, title, author, date, parents } = commit
        const head = id === active.head
        const tags = labels.get(id)
        return <button type="button" key={id} ref={selected === id ? current : null}
          className="gg-commit" aria-pressed={selected === id} onClick={() => select(id)}
          title={`${title}\n${author} · ${date}\n${id}`} style={{ minWidth: grid.width + 170 }}>
          <span className="gg-gutter" style={{ width: grid.width }}>
            <Rails row={rows[i]} grid={grid} head={head} last={i === log.length - 1} />
          </span>
          <span className="gg-summary">
            {(head || tags) && <span className="gg-labels">
              {head && <span className="gg-head">HEAD</span>}
              {tags?.map(({ kind, name }) => {
                const Icon = icons[kind]
                return <span key={`${kind}:${name}`} className={`gg-${kind}`}><Icon />{name}</span>
              })}
            </span>}
            <span className="gg-message">{parents.length > 1 && <GitMerge />}{title || '（无提交说明）'}</span>
            <span className="gg-meta"><span>{author}</span><time dateTime={date}>{shortDate(date)}</time><code>{id.slice(0, 7)}</code></span>
          </span>
        </button>
      })}
      {!log.length && !snapshot.more && <p className="gg-empty">暂无提交</p>}
      {snapshot.more && <button type="button" className="gg-more" disabled={busy} onClick={more}>加载更多提交</button>}
    </div>
  </div>
}
