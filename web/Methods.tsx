import { useEffect, useState } from 'react'
import type { listMethods } from '../src/method-catalog.ts'
import { api } from './forms.tsx'

type Methods = (ReturnType<typeof listMethods>[number] & { stale?: boolean })[]

export function useMethods(active = true) {
  const [methods, setMethods] = useState<Methods | null>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    if (!active) {
      setMethods(undefined)
      return
    }
    let live = true
    api('/methods').then(rows => {
      if (live) setMethods(rows)
    }, () => { if (live) setMethods(null) })
    return () => { live = false }
  }, [active, attempt])
  function reload() {
    setMethods(undefined)
    retry(n => n + 1)
  }
  function rejectRevision(revision: string) {
    setMethods(rows => rows?.map(m => m.revision === revision ? { ...m, stale: true } : m))
  }
  return { methods, reload, rejectRevision }
}

function format(method: Methods[number]) {
  return (method.kind === 'directory' ? '完整包' : '仅单文件') + (method.disableModelInvocation ? ' · 仅手动' : '')
}

function handbookGap(gap: string) {
  return '手册缺口：' + gap.replace(/，实际 不可用$/, '（不可用）')
}

function Origin({ method }: { method: Methods[number] }) {
  return <>来源 {method.source} · {method.version} · 修订 <code title={method.revision}>{method.revision.slice(0, 8)}</code></>
}

export function MethodPicker({ methods, selected, cleared, change, busy }: {
  methods: Methods | null | undefined; selected?: Methods[number]; cleared?: string; change: (revision: string) => void; busy: boolean
}) {
  if (!methods?.length) {
    if (!cleared) return methods === null ? <small role="status">无法读取方法目录，仍可正常委派。</small> : null
    return <small role="status">{methods === undefined ? '正在刷新方法列表' : methods === null ? '方法列表刷新失败' : '方法列表已刷新，暂无可选方法'}，原选 {cleared} 已清空。可按「不指定」委派。</small>
  }
  return <div className="method-picker">
    <label>本次专业方法（可选）
      <select value={selected?.revision ?? ''} disabled={busy} onChange={e => change(e.target.value)}>
        <option value="">不指定（默认）</option>
        {methods.map(m => <option key={m.revision} value={m.revision} disabled={m.stale}>
          {m.name} · {m.stale ? '修订已失效' : format(m)}
        </option>)}
      </select>
    </label>
    {cleared && <small role="status">方法列表已刷新，原选 {cleared} 已清空。请重新选择，否则按「不指定」委派。</small>}
    {selected && <div role="status">
      <small><Origin method={selected}/></small>
      <small>仅本次指定。正文、引用和纠偏不会触发调用。</small>
      {selected.blockers.map((gap, i) => <small className="method-gap" key={i}>{handbookGap(gap)}</small>)}
    </div>}
  </div>
}

export function MethodCatalog({ methods }: { methods: Methods | null | undefined }) {
  return <section aria-label="专业方法" className="panel cap-list method-catalog">
    <h2>专业方法</h2>
    {methods === undefined ? <p>正在读取方法目录…</p> : methods === null ? <p>无法读取方法目录，仍可正常委派。</p> :
      !methods.length ? <p>暂未登记专业方法。</p> : <>
        <p>委派时可选一个方法。已派发的工作不跟随新版。</p>
        {methods.map(method => <div className="cap-item" key={method.revision}>
          <div>
            <h3>{method.name} <small>{format(method)}</small></h3>
            <p><Origin method={method}/></p>
            {method.blockers.map((gap, i) => <div className="cap-warning" key={i}>{handbookGap(gap)}</div>)}
          </div>
        </div>)}
      </>}
  </section>
}
