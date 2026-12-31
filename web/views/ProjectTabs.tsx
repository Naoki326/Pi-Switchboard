import { useEffect, useEffectEvent, useRef, useState, type Dispatch } from 'react'
import type { View } from '../../src/artifacts/view-package.ts'
import type { Action, Pane } from '../reader/session.ts'
import type { Reading } from '../reader/useArtifact.ts'

export type Choice = { view: Pick<View, 'id' | 'name' | 'digest' | 'version'>; projection: number }
export type Catalog = { runId: string; digest: string; views: Choice['view'][]; matches: { projection: number; ids: string[]; selected: string | null }[] }
const reasons: Record<string, string> = {
  timeout: '项目视图超时', coverage: '项目视图未覆盖这个片段', limit: '项目视图超出容量，请拆分投影',
  missing: '项目视图已撤下或不再兼容', tree: '项目视图返回了无效画布', resource: '投影资源不可用',
}

export function useProject(reading: Reading | undefined, pane?: Pane, dispatch?: Dispatch<Action>) {
  const [choices, setChoices] = useState<Choice[]>([])
  const [requested, request] = useState(false)
  const [choice, choose] = useState<Choice>()
  const [module, load] = useState<typeof import('./ProjectView.tsx')>()
  const [warning, warn] = useState('')
  const timer = useRef<number>(undefined)
  const active = pane?.view === 'project'
  function fail(reason: string) {
    if (!pane || !active) return
    warn((reasons[reason] ?? '项目视图不可用') + '，已返回正文。')
    dispatch?.({ type: 'fallback', slot: pane.slot, runId: pane.runId })
  }
  const failed = useEffectEvent(fail)
  useEffect(() => {
    if (!reading?.viewsUrl || !reading.catalog) return
    if (reading.catalog === 'deferred' && !requested) return
    const url = reading.viewsUrl(), controller = new AbortController()
    const { signal } = controller
    let poll: number
    async function refresh() {
      try {
        let catalog = reading?.catalog
        if (active || catalog === 'deferred' || choice) {
          const res = await fetch(url, { signal })
          if (!res.ok) throw Error()
          catalog = await res.json()
        }
        if (signal.aborted || !catalog || catalog === 'deferred') return
        const { runId, digest, views, matches } = catalog
        if (runId !== reading?.runId || digest !== reading.digest) throw Error()
        const options = matches.flatMap(({ projection, ids, selected }) =>
          views.filter(v => ids.includes(v.id)).sort((a, b) => Number(b.id === selected) - Number(a.id === selected))
            .map(view => ({ view, projection })))
        setChoices(options)
        if (active && !options.some(c => c.view.id === choice?.view.id && c.projection === choice.projection)) failed('missing')
      } catch { if (!signal.aborted && active) failed('missing') }
      if (!signal.aborted && active) poll = window.setTimeout(refresh, 2000)
    }
    void refresh()
    return () => { controller.abort(); clearTimeout(poll) }
  }, [reading, active, choice, requested])
  useEffect(() => {
    if (!active) return
    let live = true
    timer.current = window.setTimeout(() => failed('timeout'), 3000)
    void import('./ProjectView.tsx').then(m => { if (live) load(m) }, () => { if (live) failed('unsupported') })
    return () => { live = false; clearTimeout(timer.current) }
  }, [active, choice])
  const open = (option: Choice) => {
    if (!pane) return
    warn('')
    choose(option)
    dispatch?.({ type: 'view', slot: pane.slot, view: 'project' })
  }
  const index = choices.findIndex(c => c.view.id === choice?.view.id && c.projection === choice.projection)
  return {
    tab: reading?.catalog === 'deferred' && !requested ? <button onClick={() => request(true)}>查看项目视图</button>
      : choices.length === 1 ? <button aria-pressed={active} onClick={() => open(choices[0])}>{choices[0].view.name}</button>
      : choices.length > 1 && <select aria-label="项目视图" value={active ? index : -1} onChange={e => open(choices[Number(e.target.value)])}>
        <option disabled value={-1}>项目视图…</option>
        {choices.map(({ view, projection }, i) => <option key={i} value={i}>{view.name} · {projection + 1}</option>)}
      </select>,
    content: active && choice && reading && module ? <module.ProjectView key={choice.view.digest + ':' + choice.projection}
      reading={reading} choice={choice} target={pane.target} fail={fail} ready={() => clearTimeout(timer.current)}
      select={anchor => dispatch?.({ type: 'select', slot: pane.slot, anchor })}/>
      : !active && warning && <p role="status">{warning}</p>,
  }
}
