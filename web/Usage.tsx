import { useEffect, useState } from 'react'
import type { UsageReport } from '../src/usage.ts'
import './usage.css'

type Props = { kind: 'mail' | 'run'; id: string | number; active: boolean; lab: boolean }
const scopes = { single: '本次', session: '本会话', task: '整项工作' }
const number = (value: number | null) => value === null ? '未知' : value.toLocaleString('zh-CN')
const percent = (ratio: number) => (ratio * 100).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + '%'
function duration(ms: number | null) {
  if (ms === null) return '未知'
  if (ms < 1000) return `${ms} 毫秒`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} 秒`
  return `${Math.floor(ms / 60000)} 分 ${Math.floor(ms % 60000 / 1000)} 秒`
}

type Attempt = UsageReport['requests'][number]

function resetSignal(value: string | null | undefined) {
  return value && value.length <= 48 && /^(?:\d+(?:\.\d+)?(?:ms|[dhms]))+$/.test(value) ? value : '未知'
}

function SourceUsage({ name, attempts, lab }: { name: string; attempts: Attempt[]; lab: boolean }) {
  const counts = { waiting: 0, sending: 0, sent: 0, finished: 0, unknown: 0, cancelled: 0, failed: 0 }
  const sentRequests = new Set<string>()
  const conditions = new Set<string>()
  let sent = 0
  let latest: Attempt | undefined
  let limited: Attempt | undefined
  for (const attempt of attempts) {
    counts[attempt.state]++
    if ((attempt.state === 'unknown' || attempt.state === 'waiting') && attempt.recheck) {
      for (const condition of attempt.recheck.split('\n')) conditions.add(condition)
    }
    if (attempt.sentAt !== null) {
      sent++
      sentRequests.add(attempt.requestId)
      if (attempt.sentAt >= (latest?.sentAt ?? 0)) latest = attempt
    }
    if (attempt.status === 429 && (attempt.sentAt ?? 0) >= (limited?.sentAt ?? 0)) limited = attempt
  }
  const states = [`在途 ${counts.sent}`, `远端未知 ${counts.unknown}${counts.unknown ? '（仍占位）' : ''}`]
  for (const [state, label] of [['waiting', '排队'], ['sending', '发送中'], ['cancelled', '取消'], ['failed', '失败']] as const) {
    if (counts[state]) states.push(`${label} ${counts[state]}`)
  }
  const remaining = latest?.remaining ?? null
  const reported = remaining !== null && Number.isSafeInteger(remaining) && remaining >= 0 ? number(remaining) : '未知'
  return <div role="group" aria-label={name}>
    <div className="usage-heading">
      <strong>出口尝试 {attempts.length} 次 · 已发送 {sent} 次 · 发送重试 {sent - sentRequests.size} 次</strong>
      <span>{name}</span>
    </div>
    <div>{states.join(' · ')}</div>
    {limited && <div>限流记录 · 429 退避{limited.retryAt ? `至 ${new Date(limited.retryAt).toLocaleString('zh-CN', { hour12: false })}` : '截止时间未知'}</div>}
    {(counts.unknown > 0 || limited) && <div>同来源新请求可能等待，不影响其他来源。</div>}
    {(counts.unknown > 0 || conditions.size > 0) && <div>
      {!counts.unknown && '同来源有请求仍占位。'}{[...conditions].join('')}等待或重启不代表远端已结束。
    </div>}
    <div>{lab ? '演练信号' : '提供方报告'}{latest && '（最近发送）'} · 剩余请求 {reported} · 刷新 {resetSignal(latest?.reset)}</div>
  </div>
}

function Outbound({ requests, lab }: { requests: Attempt[]; lab: boolean }) {
  if (!requests.length) return <p>本次未记录出口尝试，提供方额度与刷新未知。</p>
  const sources = Map.groupBy(requests, attempt => attempt.source)
  return <div className="usage-outbound">
    {Array.from(sources, ([source, attempts], index) => {
      const name = /^[a-f0-9]{12}$/.test(source) ? `来源 ${source}` : `本次来源 ${index + 1}`
      return <SourceUsage key={name} name={name} attempts={attempts} lab={lab} />
    })}
    仅含本次受管请求。剩余请求数和用量不代表订阅余额。
  </div>
}

function Details({ kind, id, active, lab }: Props) {
  const [data, setData] = useState<UsageReport>()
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
        const report: UsageReport = await response.json()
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
  const breakdown = <>
    <dl>{fields.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
    <p>命中率按读取量占全部输入的比例计算。复用会话不代表命中缓存。未报告或无法区分的零值显示为未知。</p>
  </>
  return <>
    <div className="usage-scopes" role="group" aria-label="统计范围">
      {(Object.keys(scopes) as (keyof typeof scopes)[]).map(key => data[key] &&
        <button type="button" key={key} aria-pressed={scope === key} onClick={() => setScope(key)}>{scopes[key]}</button>)}
    </div>
    {scope === 'single' && <Outbound requests={data.requests ?? []} lab={lab} />}
    {!stats.recorded ? <p>{active ? '等待统计记录…' : '没有本次统计记录，历史用量未知。'}</p> : <>
      {scope !== 'task' && <p>{continuity} · {scope === 'session' ? '最近' : '本次'}上下文估算 {number(context)}
        {limit ? ` / ${number(limit)}${context !== null ? `（${percent(context / limit)}）` : ''}` : ''}</p>}
      {scope !== 'single' && <p>已记录 {stats.recorded} / {stats.count} 次{scope === 'task' ? '，含关联咨询，按执行分别计时' : ''}</p>}
      {stats.running > 0 && <p>尚未结束，仅统计已返回的用量。</p>}
      {stats.partial && <p>{stats.interrupted ? '有中断记录。' : ''}数据不完整，仅列已知用量。</p>}
      {stats.total === null && cost === null ? <details>
        <summary>用量明细 · 总 Token 和费用未知 · 耗时 {duration(stats.elapsed)}</summary>
        {breakdown}
      </details> : breakdown}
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
