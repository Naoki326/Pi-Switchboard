import { useEffect, useRef, useState } from 'react'
import type { GitTarget, RunSummary } from '../src/model.ts'
import { api } from './forms.tsx'
import { time } from './work.ts'

const labels = {
  queued: '上线排队中', checking: '上线检查中', switching: '正在切换正式服务',
  conflict: '合并冲突 · 未上线', succeeded: '上线成功', failed: '上线失败', rolled_back: '上线已回滚',
}

export type Receipt = { releaseId: string; previous?: string }

// 在 POST 已受理、工作台尚未同步时，不把上一次的失败当成本次结果。
function syncing(run: RunSummary, receipt?: Receipt) {
  return receipt && run.release?.id !== receipt.releaseId && run.release?.id === receipt.previous
}

export function releaseBlock(run: RunSummary, receipt?: Receipt) {
  if (syncing(run, receipt)) return '已提交上线请求，正在同步进度。'
  const status = run.release?.status
  if (status === 'queued' || status === 'checking' || status === 'switching') return labels[status] + '，无需重复提交。'
  if (!run.releasable || !run.revision) return '此版本不可上线。请选择可上线的开发成果。'
}

export function ReleaseNotice({ taskId, run, blocked }: { taskId: number; run: RunSummary; blocked?: string }) {
  return <div className="release-notice" role="status">
    <strong>工作 #{taskId}{run.revision && <> · {blocked ? '版本' : '将上线版本'} <code>{run.revision.slice(0, 12)}</code></>}</strong>
    {blocked ? <p>{blocked}不会作为补充要求发送给模型。</p> : <>
      {run.release?.status === 'succeeded' && <p>此版本上次已上线成功。确定要再次上线吗？</p>}
      <p>正式入口：<code>https://bs.pc/switchboard/</code></p>
      <p>确认后将合并并验证此版本。通过后切换正式工作台，影响所有用户。切换期间可能短暂断开，页面会自动重连。</p>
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
  const target = git ?? run.gitTarget
  if (!run.deliveryCommit && !target) return null
  return <section className="git-status" aria-label="Git 交付与推送">
    {run.deliveryCommit && <p>交付提交（独立私有 Git） <code>{run.deliveryCommit}</code></p>}
    {target && <GitDestination target={target} />}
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

export function ReleaseStatus({ run, receipt }: { run: RunSummary; receipt?: Receipt }) {
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (receipt) panel.current?.scrollIntoView({ block: 'nearest' })
  }, [receipt])
  const release = syncing(run, receipt) ? undefined : run.release
  if (!release && !receipt) return null
  return <div className="release-status" data-status={release?.status} role="status" aria-label="上线状态" ref={panel}>
    <div className="line">
      <strong>{release ? labels[release.status] : '已提交上线请求'}</strong>
      <code>{(release?.revision ?? run.revision)?.slice(0, 12)}</code>
      {release && <time className="end">{time(release.updatedAt)}</time>}
    </div>
    <p>{release ? release.message : '正在同步进度，请勿重复提交。'}</p>
    {release?.status === 'switching' && <p>连接中断后会自动恢复，无需刷新。</p>}
    {release?.status === 'succeeded' && <a href={location.href} target="_blank" rel="noopener">刷新工作台查看新版（新标签页）</a>}
  </div>
}
