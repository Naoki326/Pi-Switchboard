import { useEffect, useRef } from 'react'
import type { RunSummary } from '../src/model.ts'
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
