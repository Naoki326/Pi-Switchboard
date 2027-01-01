import { useEffect, useState } from 'react'
import type { UsageReport } from '../src/usage.ts'
import './usage.css'

type Props = { kind: 'mail' | 'run'; id: string | number; active: boolean }
const scopes = { single: '本次', session: '本会话', task: '整项工作' }
const number = (value: number | null) => value === null ? '未知' : value.toLocaleString('zh-CN')
const percent = (ratio: number) => (ratio * 100).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + '%'
function duration(ms: number | null) {
  if (ms === null) return '未知'
  if (ms < 1000) return `${ms} 毫秒`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} 秒`
  return `${Math.floor(ms / 60000)} 分 ${Math.floor(ms % 60000 / 1000)} 秒`
}

type Attempt = {
  source: string
  state: 'waiting' | 'sending' | 'sent' | 'finished' | 'unknown' | 'cancelled' | 'failed'
  sentAt: number | null
}

type Report = UsageReport & { requests?: Attempt[] }

function Outbound({ requests }: { requests: Attempt[] }) {
  const sources = Map.groupBy(requests, attempt => attempt.source)
  return <div className="usage-outbound">
    {Array.from(sources.values(), (attempts, index) => {
      const sent = attempts.filter(a => a.sentAt !== null)
      const count = (state: Attempt['state']) => attempts.filter(a => a.state === state).length
      const unknown = count('unknown')
      const states = [`在途 ${count('sent')}`, `远端未知 ${unknown}${unknown ? '（仍占位）' : ''}`]
      for (const [state, label] of [['waiting', '排队'], ['sending', '发送中'], ['cancelled', '取消'], ['failed', '失败']] as const) {
        const n = count(state)
        if (n) states.push(`${label} ${n}`)
      }
      return <div key={index}>
        <strong>来源 {index + 1} · 出口尝试 {attempts.length} 次 · 已发送 {sent.length} 次</strong>
        <div>{states.join(' · ')}</div>
      </div>
    })}
  </div>
}

function Details({ kind, id, active }: Props) {
  const [data, setData] = useState<Report>()
  const [scope, setScope] = useState<keyof typeof scopes>('single')
  const [error, setError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer: number | undefined
    async function load() {
      try {
        const response = await fetch(`./api/usage/${kind}/${encodeURIComponent(id)}`, { signal })
        if (!response.ok) throw Error()
        const report: Report = await response.json()
        if (signal.aborted) return
        setData(report)
        setError(false)
      } catch {
        if (!signal.aborted) setError(true)
      }
      if (active && !signal.aborted) timer = window.setTimeout(load, 3000)
    }
    void load()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [kind, id, active])

  if (error) return <p role="status">统计暂不可用，重新展开可重试。</p>
  if (!data) return <p role="status">正在读取统计…</p>
  const stats = data[scope] ?? data.single
  const { context, window: limit, cost } = stats
  const continuity = data.reused ? '本次复用了会话' : data.mode === 'fork' ? '从历史分叉为新会话'
    : data.mode === 'rebuild' ? '已重建会话' : data.mode === 'separate' ? '独立会话' : '未见此前复用记录'
  const fields = [
    [scope === 'single' ? '耗时' : '累计耗时', duration(stats.elapsed)],
    ['总 Token', number(stats.total)],
    ['普通输入', number(stats.input)], ['输出', number(stats.output)],
    ['缓存读取', number(stats.cacheRead)], ['缓存写入', number(stats.cacheWrite)],
    ['缓存命中率', stats.hitRate === null ? '未知' : percent(stats.hitRate)],
    [`费用${cost !== null && stats.estimated ? '（估算）' : ''}`, cost === null ? '未知' :
      `${stats.partialCost ? '部分 ' : ''}$${cost.toLocaleString('en-US', { maximumSignificantDigits: 6 })}`],
    ['模型回复', number(stats.replies)], ['上下文压缩', number(stats.compactions)],
  ]
  return <>
    <div className="usage-scopes" role="group" aria-label="统计范围">
      {(Object.keys(scopes) as (keyof typeof scopes)[]).map(key => data[key] &&
        <button type="button" key={key} aria-pressed={scope === key} onClick={() => setScope(key)}>{scopes[key]}</button>)}
    </div>
    {scope === 'single' && data.requests && <Outbound requests={data.requests} />}
    {!stats.recorded ? <p>{active ? '等待统计记录…' : '没有本次统计记录，历史用量未知。'}</p> : <>
      {scope !== 'task' && <p>{continuity} · {scope === 'session' ? '最近' : '本次'}上下文估算 {number(context)}
        {limit ? ` / ${number(limit)}${context !== null ? `（${percent(context / limit)}）` : ''}` : ''}</p>}
      {scope !== 'single' && <p>已记录 {stats.recorded} / {stats.count} 次{scope === 'task' ? '，含关联咨询，按执行分别计时' : ''}</p>}
      {stats.running > 0 && <p>执行中，仅统计已返回的用量。</p>}
      {stats.partial && <p>{stats.interrupted ? '有中断记录。' : ''}数据不完整，仅列已知用量。</p>}
      <dl>{fields.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
      <p>命中率按读取量占全部输入的比例计算。复用会话不代表命中缓存。未报告或无法区分的零值显示为未知。</p>
    </>}
  </>
}

export function Usage(props: Props) {
  const [open, setOpen] = useState(false)
  return <details className="sb-usage" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>用量统计</summary>
    {open && <Details key={`${props.kind}:${props.id}`} {...props} />}
  </details>
}
