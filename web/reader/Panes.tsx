import type { Dispatch, ReactNode } from 'react'
import { ArrowLeftRight, PanelRightOpen, X } from 'lucide-react'
import type { RunSummary, Task } from '../../src/model.ts'
import { attempt } from '../work.ts'
import { views, type Action, type ReaderSession } from './session.ts'

type Controls = { session: ReaderSession; dispatch: Dispatch<Action> }

export function PaneControls({ session, dispatch, task, versions }: Controls & { task?: Task; versions: RunSummary[] }) {
  const { main, side } = session
  const valid = !task || versions.some(v => v.id === main.runId)
  const option = (v: RunSummary) => <option key={v.id} value={v.id}>
    {attempt(task!, v.id)} · {v.executor}{v.revision && ` · ${v.revision.slice(0, 8)}`}{v.rejectedAt ? ' · 已退回' : ''}
  </option>
  const compare = (runId: string) => dispatch({ type: 'compare', runId })
  return <>
    {(versions.length > 1 || !valid || (side && side.runId !== main.runId)) && <div className="art-versions">
      <select value={main.runId} aria-label="正在阅读的版本" onChange={e => dispatch({ type: 'read', runId: e.target.value })}>
        {!valid && <option value={main.runId} disabled>所读交付已失效</option>}{versions.map(option)}
      </select>
      <select value={side?.runId ?? ''} aria-label="对照版本" disabled={!valid} onChange={e => compare(e.target.value)}>
        <option value="">对照版本…</option>
        <option value={main.runId}>同版联动</option>
        {side && !versions.some(v => v.id === side.runId) && <option disabled value={side.runId}>参照已失效</option>}
        {versions.filter(v => v.id !== main.runId).map(option)}
      </select>
    </div>}
    {side && <button aria-label="互换主副窗" title="互换主副窗" onClick={() => dispatch({ type: 'swap' })}><ArrowLeftRight/></button>}
    <button disabled={!side && !valid} aria-label={side ? '关闭副窗' : '副窗'} title={side ? '关闭副窗' : undefined}
      onClick={() => compare(side ? '' : main.runId)}>
      {side ? <X/> : <><PanelRightOpen/>副窗</>}
    </button>
  </>
}

export function Panes({ session, dispatch, children }: Controls & { children: ReactNode }) {
  const { main, side, layout } = session
  return <div className="reader-panes">
    {side && <div className="pane-tabs" role="group" aria-label="对读方式">
      {(['main', 'side', 'stack'] as const).map(mode => <button key={mode} aria-pressed={layout === mode}
        onClick={() => dispatch({ type: 'layout', layout: mode })}>
        {mode === 'main' ? `主窗 · ${views[main.view]}` : mode === 'side' ? `副窗 · ${views[side.view]}` : '上下'}
      </button>)}
    </div>}
    <div className={'art-pages' + (side ? ' art-compare' : '')} data-layout={layout} data-main={main.slot}>{children}</div>
  </div>
}
