import { useEffect, useState } from 'react'
import { HardDrive, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react'
import { api, Modal } from './forms.tsx'
import { time } from './work.ts'
import './storage.css'

type Policy = { backupDays: number | null; failedDays: number | null }
type Report = {
  at: string; development: number; releases: number; backups: number
  change?: { development:number; releases:number; backups:number }
  reclaimable: number; items: number; backupItems: number; protectedBackups: number; removed: number; error?: string
}
type Storage = { steward: string; policy: Policy; report: Report | null; busy: boolean }
type Action = 'load' | 'scan' | 'policy' | 'clean'
const disabledPolicy = { backupDays: null, failedDays: null }
const enabled = (policy: Policy) => policy.backupDays !== null || policy.failedDays !== null
const retention = (days: number | null) => days === null ? '不清理' : `保留 ${days} 天`
const summary = (policy: Policy) => `发布备份${retention(policy.backupDays)}，失败发布副本${retention(policy.failedDays)}`
const protection = '手工备份、日志和历史版本不会删除，至少保留最近一份有效发布备份。'
const scope = (report: Report) => `发布临时文件或目录 ${report.items-report.backupItems} 项，发布备份 ${report.backupItems} 份`
const amount = (report: Report) => `${report.items} 项，预计可回收 ${size(report.reclaimable)}`

function days(value: string) {
  if (value === '') return null
  if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value)
}

function size(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  let unit = 0
  while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit++ }
  return `${bytes.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} ${units[unit]}`
}

export function StoragePanel() {
  const [data, setData] = useState<Storage>()
  const [pending, setPending] = useState<Action>()
  const [result, setResult] = useState<{ action: Action; error?: string; message?: string }>()
  const [draft, setDraft] = useState<{ backupDays: string; failedDays: string }>()
  const [confirmation, confirm] = useState<Report | Policy>()

  async function request(action: Action, body?: object) {
    confirm(undefined)
    setPending(action)
    setResult(undefined)
    try {
      const next: Storage = await api(action === 'load' ? '/storage' : '/storage/' + action, body)
      setData(next)
      if (action === 'policy') {
        setDraft(undefined)
        setResult({ action, message: enabled(next.policy) ? '策略已保存，下次巡检生效。' : '保留天数策略已停用。' })
      } else if (action !== 'load' && next.report && !next.report.error && !next.busy) {
        setResult({ action, message: action === 'scan' ? '扫描完成。' : `清理完成，实际回收 ${size(next.report.removed)}。` })
      }
    } catch (e) {
      setResult({ action, error: String(e) })
    } finally { setPending(undefined) }
  }
  useEffect(() => { void request('load') }, [])

  const feedback = result?.error ? <div role="alert">{result.error}</div> :
    result?.message && <div className="cap-saved" role="status">{result.message}</div>
  if (!data) return result?.error ? <section className="panel">{feedback}
    <button onClick={() => request('load')}>重新加载存储</button></section> : <p role="status">正在读取存储信息…</p>

  const { report, policy, steward } = data
  const busy = !!pending || data.busy
  const fields = draft ?? { backupDays: String(policy.backupDays ?? ''), failedDays: String(policy.failedDays ?? '') }
  const backupDays = days(fields.backupDays), failedDays = days(fields.failedDays)
  const dirty = backupDays !== policy.backupDays || failedDays !== policy.failedDays
  const invalid = backupDays === undefined || failedDays === undefined
  const preview = report && !report.error && report.items > 0 ? report : undefined

  return <div className="storage cap-runtime">
    <section className="panel">
      <header className="line"><h2><HardDrive/>存储</h2>
        <button className="end" disabled={busy} onClick={() => request('scan', {})}><RefreshCw/>{pending === 'scan' ? '扫描中…' : '手动扫描'}</button>
      </header>
      <p>每天空闲时巡检，由维护人 {steward} 监督。清理由工作台按固定规则执行，不能指定路径。</p>
      <p>上次巡检：{report ? <time dateTime={report.at}>{time(report.at)}</time> : '尚未巡检'} · 容量按逻辑字节数计算</p>
      {data.busy && <div className="line notice" role="status">存储维护进行中，请稍后刷新。
        <button disabled={!!pending} onClick={() => request('load')}>刷新状态</button></div>}
      {report && <>
        {report.error && <div role="alert">巡检异常：{report.error}。请重新扫描。</div>}
        <dl className="storage-usage">
          <div><dt>开发历史</dt><dd>{size(report.development)}</dd></div>
          <div><dt>发布副本</dt><dd>{size(report.releases)}</dd></div>
          <div><dt>备份</dt><dd>{size(report.backups)}</dd></div>
        </dl>
        {report.change && <p>较上次扫描：{(['development','releases','backups'] as const).map((key,i) => {
          const delta = report.change![key]
          return ['开发历史','发布副本','备份'][i] + (delta === 0 ? '不变' : (delta > 0 ? ' +' : ' −') + size(Math.abs(delta)))
        }).join(' · ')}</p>}
      </>}
      <div className="cap-item">
        <div><h3>回收预览</h3>
          <p>{!report ? '手动扫描后可查看可回收空间。' : report.error ? '本次预览不可用。' :
            preview ? <strong>{amount(preview)}</strong> : '暂无可清理的项目。'}</p>
          {preview && <p>将清理：{scope(preview)}。</p>}
          {report && <p>保留 {report.protectedBackups} 份备份 · 上次操作实际回收 {size(report.removed)}</p>}
        </div>
        <button className="danger" disabled={busy || !preview} onClick={() => confirm(preview)}><Trash2/>{pending === 'clean' ? '清理中…' : '手动清理'}</button>
      </div>
      <p>预览和手动清理使用已保存的策略。成功发布的验证副本自动回收；启用前的旧成功副本仅可按预览手动回收。</p>
      {result?.action !== 'policy' && feedback}
    </section>
    <form className="panel" data-config="policy" onSubmit={e => {
      e.preventDefault()
      if (!busy && dirty && !invalid) confirm({ backupDays, failedDays })
    }}>
      <h2><ShieldCheck/>自动清理策略</h2>
      <p>备份策略只处理工作台成功发布生成的备份。{protection}</p>
      <p>天数须为非负整数。填 0 表示无需等待，留空则不清理该类。保存后从下次巡检起按策略自动删除。</p>
      <div className="cap-fields">
        {([['backupDays', '备份保留天数'], ['failedDays', '失败发布副本保留天数']] as const).map(([key, label]) =>
          <label key={key}>{label}<input inputMode="numeric" placeholder="不清理" disabled={busy} value={fields[key]}
            aria-invalid={days(fields[key]) === undefined} onChange={e => {
              setDraft({ ...fields, [key]: e.target.value })
              if (result?.action === 'policy') setResult(undefined)
            }}/></label>)}
      </div>
      {invalid && <div role="alert">保留天数请填写非负整数或留空。</div>}
      <p>已保存：{enabled(policy) ? summary(policy) : '保留天数策略已停用'}{dirty && ' · 有未保存的更改'}</p>
      <footer>
        {enabled(policy) && <button type="button" disabled={busy} onClick={() => confirm(disabledPolicy)}>停用策略</button>}
        <button type="submit" className="primary end" disabled={busy || !dirty || invalid}>{pending === 'policy' ? '保存中…' : '保存策略'}</button>
      </footer>
      {result?.action === 'policy' && feedback}
    </form>
    {confirmation && <Modal title={'at' in confirmation ? '确认手动清理' : '确认保存策略'} close={() => confirm(undefined)}>
      <div className="sb-editor">
        {'at' in confirmation ? <>
          <strong>将删除 {time(confirmation.at)} 预览中的 {amount(confirmation)}。此操作不可撤销。</strong>
          <p>回收范围：{scope(confirmation)}。</p>
          <p>按已保存的策略执行：{summary(policy)}。包括预览中的旧成功副本，不使用未保存的更改。</p>
        </> : enabled(confirmation) ? <>
          <strong>{summary(confirmation)}。</strong>
          <p>保存后从下次巡检起，工作台将按以上策略自动删除到期的目录。删除不可撤销。</p>
        </> : <p>停用后不再按天数清理发布备份和失败发布副本。新成功发布的验证副本仍会自动回收。</p>}
        <p>{protection}</p>
        <div className="sb-actions">
          <button data-initial-focus onClick={() => confirm(undefined)}>取消</button>
          {'at' in confirmation ? <button className="danger" onClick={() => request('clean', { at: confirmation.at })}>确认清理</button> :
            <button className="primary" onClick={() => request('policy', confirmation)}>确认保存</button>}
        </div>
      </div>
    </Modal>}
  </div>
}
