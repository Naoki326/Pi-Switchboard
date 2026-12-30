import { useEffect, useRef, useState } from 'react'
import type { Candidate, CandidatePreview, GitTarget, Release, RunSummary } from '../src/model.ts'
import { api } from './forms.tsx'
import { time } from './work.ts'

const labels = {
  queued: '上线排队中', checking: '上线检查中', switching: '正在切换正式服务',
  conflict: '合并冲突 · 未上线', succeeded: '上线成功', failed: '上线失败', rolled_back: '上线已回滚',
}

const rollbackLabels = {
  queued:'回退排队中', checking:'回退检查中', switching:'正在回退服务', conflict:'未回退',
  succeeded:'回退成功', failed:'回退失败', rolled_back:'回退失败 · 已自动恢复',
}
const label = (release: Release) => (release.rollbackId ? rollbackLabels : labels)[release.status]
export type Receipt = { releaseId: string; previous?: string; rollback?: boolean }
const submitted = (receipt?: Receipt) => receipt?.rollback ? '已提交回退请求' : '已提交上线请求'

// 在 POST 已受理、工作台尚未同步时，不把上一次的失败当成本次结果。
function syncing(run: RunSummary, receipt?: Receipt) {
  const latest = run.releases?.[0] ?? run.release
  return receipt && latest?.id !== receipt.releaseId && latest?.id === receipt.previous
}

export function releaseBlock(run: RunSummary, receipt?: Receipt) {
  if (syncing(run, receipt)) return submitted(receipt) + '，正在同步进度。'
  const status = run.release?.status
  if (status === 'queued' || status === 'checking' || status === 'switching') return label(run.release!) + '，无需重复提交。'
  if (run.overall?.candidateId && run.overall.gaps.length && run.release?.relation !== 'older') return '整体候选仍有缺口，请先补齐依据并通过联调。'
  if (!run.releasable || !run.revision) return '此版本不可上线。请选择可上线的开发成果。'
}

export function ReleaseNotice({ taskId, run, blocked, rollback, candidate, preview }: {
  taskId: number; run: RunSummary; blocked?: string; rollback?: Release; candidate?: Candidate; preview?: CandidatePreview
}) {
  const live = run.runningService
  if (rollback) return <div className="release-notice" role="status">
    <strong>回退正式服务 · 影响所有用户</strong>
    {live && <p>当前：工作 #{live.taskId} · {time(live.switchedAt)} · <code>{live.version.slice(0,12)}</code></p>}
    {blocked ? <p>{blocked}</p> : <>
      <p>回退到：工作 #{taskId} · {time(rollback.service!.switchedAt)} · <code>{rollback.service!.version.slice(0,12)}</code></p>
      <p>后续上线可能不再生效：{rollback.affectedTasks?.map(id => `工作 #${id}`).join('、')}。</p>
      <p>切换完整软件，不合并交付、不推送 Git，保留工作数据与验收。切换时可能短暂断开。</p>
    </>}
  </div>
  return <div className="release-notice" role="status">
    <strong>工作 #{taskId}{run.revision && <> · {blocked ? '交付' : '待合并交付'} <code>{run.revision.slice(0, 12)}</code></>}</strong>
    {blocked ? <p>{blocked}不会作为补充要求发送给模型。</p> : <>
      {live ? <p>当前：工作 #{live.taskId} · <code>{live.version.slice(0,12)}</code></p> : <p>当前服务版本待核实</p>}
      {candidate && <>
        <p>整体候选 <code>{candidate.id.slice(0,8)}</code> · 父任务交付 <code>{run.id.slice(0,8)}</code></p>
        {candidate.inputs.map(input => <p key={input.runId}>子任务 #{input.taskId} · 交付 <code>{input.runId.slice(0,8)}</code> · 版本 <code>{input.tree.slice(0,12)}</code>：{input.paths.join('、')}</p>)}
        {preview && <p>正式基线 <code>{preview.head.slice(0,12)}</code> · {preview.conflict ?? (preview.files.length ? `预计变更：${preview.files.join('、')}` : '没有新增差异')}。合并后重新联调。</p>}
      </>}
      {run.release?.status === 'succeeded' && <p>此交付上次已上线成功。本次重新合并到当前源码，不恢复历史服务版本。</p>}
      <p>正式入口：<code>{new URL('.', window.location.href).href}</code></p>
      <p>确认后将此交付合并到当前源码，验证合并结果后切换正式工作台，影响所有用户。切换期间可能短暂断开，页面会自动重连。</p>
      <p>正常上线不调用模型，不会代你验收或改变归档状态。</p>
    </>}
  </div>
}

function GitDestination({ target }: { target: GitTarget }) {
  return <span>Git 操作由{target.steward}负责 · 远端 <code>{target.repo}</code> · 分支 <code>{target.branch}</code></span>
}

export function GitOptions({ target, busy }: { target: GitTarget; busy: boolean }) {
  return <div className="git-options" onKeyDown={e => {
    // 输入工单或标签时按回车不代替「确认上线」。
    if (e.key === 'Enter') e.preventDefault()
  }}>
    <div><GitDestination target={target} />
      <p>上线成功后自动推送正式集成提交，代码将公开。以下两项留空则不评论、不发包。</p>
    </div>
    <label>GitHub Issue 编号（可选）
      <input name="issue" inputMode="numeric" autoComplete="off" disabled={busy} pattern="[1-9][0-9]*" title="请输入正整数编号"
        onChange={e => e.target.setCustomValidity(Number(e.target.value) > Number.MAX_SAFE_INTEGER ? '工单编号过大，无法准确提交' : '')} />
      <small>公开评论该工单，不关单。</small>
    </label>
    <label>新版本标签（可选）
      <input name="tag" autoComplete="off" disabled={busy} placeholder="vX.Y.Z" pattern="v[0-9]+\.[0-9]+\.[0-9]+" title="格式为 vX.Y.Z，例如 v1.2.3" />
      <small>公开打 Tag、发布 GitHub Release 和源码 zip，不发布到 npm。</small>
    </label>
  </div>
}

const gitLabels = { pending: '等待处理', running: '处理中', pushed: '已完成', failed: '处理失败' }

function RetryGit({ id, refresh }: { id: string; refresh: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  async function retry() {
    setBusy(true)
    fail('')
    try {
      await api(`/releases/${id}/retry-git`, {})
      await refresh()
    } catch (e) {
      fail(String(e))
    } finally {
      setBusy(false)
    }
  }
  return <div className="line">
    <button type="button" disabled={busy} onClick={retry}>{busy ? '正在提交…' : '重试 Git 后续操作'}</button>
    <small>继续未完成的公开操作，不会再次上线。</small>
    {error && <div role="alert">{error}</div>}
  </div>
}

export function GitStatus({ run, receipt, refresh }: { run: RunSummary; receipt?: Receipt; refresh: () => Promise<void> }) {
  const release = syncing(run, receipt) ? undefined : run.release
  const git = release?.git
  const rollback = release?.rollbackId || (syncing(run,receipt) && receipt?.rollback)
  const target = rollback ? undefined : git ?? run.gitTarget
  if (!run.deliveryCommit && !target && !release?.relation) return null
  return <section className="git-status" aria-label="Git 交付与推送">
    {run.deliveryCommit && <p>交付提交（独立私有 Git） <code>{run.deliveryCommit}</code></p>}
    {target && (git || !release) && <GitDestination target={target} />}
    {rollback ? <p>回退服务不修改 Git 分支，不推送。</p> : !target && release?.relation && <p>本次未记录正式集成提交或推送结果。</p>}
    {target && !git && <p>{release?.status === 'succeeded' ? '本次历史上线未记录 Git 推送状态。' : '上线成功后自动推送正式集成提交，代码将公开。'}</p>}
    {release && git && <>
      {git.commit && <p>正式集成 SHA <code>{git.commit}</code></p>}
      <div role="status">
        <strong>{git.pushed ? '已推送' : '未推送'}</strong> · Git 后续操作：<b data-state={git.state}>{gitLabels[git.state]}</b>
        {git.issue && <p>GitHub Issue #{git.issue} · 公开评论，不关单</p>}
        {git.tag && <p>公开发包：Tag <code>{git.tag}</code> · GitHub Release 和源码 zip（非 npm）</p>}
        <p>{git.message}</p>
      </div>
      {git.state === 'failed' && <RetryGit key={release.id} id={release.id} refresh={refresh} />}
    </>}
  </section>
}

function comparison(release: Release) {
  if (release.status !== 'succeeded') return label(release)
  if (release.relation === 'current') return '当前运行中'
  if (release.relation === 'older') return '历史旧版'
  if (release.relation === 'newer') return '后来的版本'
  return '版本关系待核实'
}

export function ReleaseStatus({ run, receipt, select }: { run: RunSummary; receipt?: Receipt; select: (id: string) => void }) {
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (receipt) panel.current?.scrollIntoView({ block: 'nearest' })
  }, [receipt])
  const release = syncing(run, receipt) ? undefined : run.release
  if (!release && !receipt && !run.releasable && !run.releases) return null
  const live = run.runningService
  const pending = syncing(run, receipt)
  return <div className="release-status" data-status={release?.status} role="status" aria-label="上线状态" ref={panel}>
    <div>所读交付 · {run.executor} · {time(run.endedAt ?? run.startedAt)} {run.releasable && (run.overall?.candidateId && run.overall.gaps.length ? ' · 阶段成果，补齐缺口后再上线' : ' · 可用候选')}</div>
    {live ? <p>正式服务 · 工作 #{live.taskId} 于 {time(live.switchedAt)} 切换 · <code>{live.version.slice(0,12)}</code></p>
      : <p>正式服务 · 运行版本待核实</p>}
    {live?.unchangedFrom && <p>沿用工作 #{live.unchangedFrom.taskId} 于 {time(live.unchangedFrom.switchedAt)} 上线的软件，内容未变。</p>}
    {run.releases && !pending && <select aria-label="选择上线记录" value={release?.id ?? ''} onChange={e => select(e.target.value)}>
      {run.releasable && <option value="">可用候选 · 合并此交付</option>}
      {run.releases.map((item,i) => <option key={item.id} value={item.id}>
        第 {run.releases!.length - i} 次 · {item.rollbackId && '回退 · '}{comparison(item)} · {time(item.service?.switchedAt ?? item.updatedAt)}
      </option>)}
    </select>}
    {!release && !pending ? <p>{run.releases ? '将此交付合并到当前源码，不恢复历史服务版本。' : '尚未上线 · 首次上线将合并并验证此交付。'}</p> : <>
    <div className="line">
      <strong>{release ? label(release) : submitted(receipt)}</strong>
      <span>交付 <code>{(release?.revision ?? run.revision)?.slice(0, 12)}</code></span>
      {release && <time className="end">{time(release.service?.switchedAt ?? release.updatedAt)}</time>}
    </div>
    {release?.status === 'succeeded' && <p>完整服务版本 {release.service && <code>{release.service.version.slice(0,12)}</code>} · <b>{comparison(release)}</b></p>}
    {release?.relation === 'unknown' && <p>缺少可核实的运行证据、版本关系或完整快照，不能切换到此记录。</p>}
    {release?.relation === 'older' && run.releasable && <p>如需重新合并交付，请选择「可用候选」。重新合并不会恢复此历史版本。</p>}
    <p>{release ? release.message : '正在同步进度，请勿重复提交。'}</p>
    {release?.verification && <details>
      <summary>整体候选 {release.verification.candidateId.slice(0,8)} · 合并后联调{release.verification.code === 0 ? '通过' : '失败'}</summary>
      <p>正式基线 <code>{release.verification.head}</code> · 实测组合 <code>{release.verification.target}</code></p>
      <p>命令：<code>{release.verification.command}</code> · 退出码 {release.verification.code}</p>
      <p style={{whiteSpace:'pre-wrap'}}>{release.verification.output}</p>
    </details>}
    {release?.verification && ['failed','rolled_back'].includes(release.status) && <p>请核对运行版本与上方结果，修正后重新比较再上线。</p>}
    {release?.status === 'switching' && <p>连接中断后会自动恢复，无需刷新。</p>}
    {release?.status === 'succeeded' && <a href={location.href} target="_blank" rel="noopener">刷新工作台查看当前服务（新标签页）</a>}
    </>}
  </div>
}
