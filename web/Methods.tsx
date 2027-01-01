import { Fragment, useEffect, useState } from 'react'
import type { listMethods } from '../src/method-catalog.ts'
import type { HandbookReason } from '../src/method-package.ts'
import { api } from './forms.tsx'
import './methods.css'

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
  const { version, revision } = method
  const hash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(version)
  const label = <>来源 {method.source} · {hash ? version.slice(0, 8) : version} · <span className="method-revision">
    修订 <code title={revision}>{revision.slice(0, 8)}</code></span></>
  return hash ? <details className="method-origin">
    <summary>{label}</summary>
    <div>版本 <code>{version}</code></div>
    <div>修订 <code>{revision}</code></div>
  </details> : <div className="method-origin">{label}</div>
}

function condition(reason: HandbookReason, full = false) {
  if (typeof reason === 'string') return reason
  const { kind, name, expected } = reason
  const status = full && reason.actual === undefined ? '（未核实）' : ''
  const raw = `${name} ${expected}${status}`
  if (kind === 'roles' && name === 'reviewer') return `需复核模型 ${full ? raw : name}`
  return full ? `需要${kind === 'roles' ? '角色模型' : '依赖'} ${raw}` : `需 ${raw}`
}

function HandbookGaps({ method }: { method: Methods[number] }) {
  const { handbookGaps: groups, blockers } = method
  if (!groups?.length || blockers.length === 1) {
    return blockers.map((gap, i) => <div className="method-gap cap-warning" key={i}>{handbookGap(gap)}</div>)
  }
  const names = groups.map(({ book }) => book.split('/').at(-1)!)
  return <details className="method-gap cap-warning">
    <summary>{groups.length} 份手册受阻<span> · {groups.length > 3 ? '查看全部' : '查看详情'}</span>
      {groups.slice(0, 3).map(({ book, reasons }, i) => {
        const name = names[i]
        const label = names.indexOf(name) === names.lastIndexOf(name) ? name : book
        const conditions = reasons.length > 2 ? `${reasons.length} 项条件` : reasons.map(reason => condition(reason)).join('、')
        return <span className="method-preview" key={book}>{label}：{conditions}</span>
      })}
    </summary>
    {groups.map(({ book, reasons }) => <Fragment key={book}>
      <strong>{book}</strong>
      {reasons.map((reason, i) => <div key={i}>{condition(reason, true)}</div>)}
    </Fragment>)}
  </details>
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
    {selected && <div role="status" key={selected.revision}>
      <Origin method={selected}/>
      <small>仅本次指定。正文、引用和纠偏不会触发调用。</small>
      <HandbookGaps method={selected}/>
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
            <Origin method={method}/>
            <HandbookGaps method={method}/>
          </div>
        </div>)}
      </>}
  </section>
}
