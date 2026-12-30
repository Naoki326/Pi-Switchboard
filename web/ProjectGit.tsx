import { useState } from 'react'
import { GitBranch } from 'lucide-react'
import type { Project } from '../src/model.ts'
import { api, Modal } from './forms.tsx'

type Preview = { token: string; source: string; target: string; commit: string; url: string; base: string | null; pending: string[]; expires: number }
type Stat = { path: string; added: string; deleted: string }
type Result = {
  message?: string; commit?: string; actual?: string | null; state?: string; head?: string; branch?: string
  changes?: { index: string; worktree: string; path: string }[]; commits?: { date: string; commit: string }[]
  staged?: Stat[]; unstaged?: Stat[]
}
const stats = (rows: Stat[]) => rows.map(s => `+${s.added} −${s.deleted}  ${JSON.stringify(s.path)}`).join('\n') || '无'
function output(r: Result) {
  if (r.changes) return `${r.branch} · 暂存 / 工作区\n` + (r.changes.map(c => `${c.index}${c.worktree}  ${JSON.stringify(c.path)}`).join('\n') || '工作区干净')
  if (r.commits) return r.commits.map(c => `${c.date}\n${c.commit}`).join('\n\n')
  if (r.staged && r.unstaged) return `已暂存\n${stats(r.staged)}\n\n未暂存\n${stats(r.unstaged)}`
  return [r.message, r.branch, r.commit, r.head && '本地 HEAD：' + r.head, r.actual !== undefined && '回读：' + (r.actual ?? '目标分支不存在')].filter(Boolean).join('\n')
}

export function ProjectGit({ project }: { project: Project }) {
  const [open, show] = useState(false)
  return <>
    <button className="quiet end" onClick={() => show(true)}><GitBranch/>Git</button>
    {open && <Repository project={project} close={() => show(false)} />}
  </>
}

function Repository({ project, close }: { project: Project; close: () => void }) {
  const path = `/projects/${project.id}/git/`
  const [busy, wait] = useState(false)
  const [message, describe] = useState('')
  const [target, select] = useState('')
  const [error, fail] = useState('')
  const [preview, review] = useState<Preview>()
  const [result, report] = useState<Result>()
  async function run(op: string, body: object) {
    wait(true); fail(''); report(undefined); review(undefined)
    try {
      const value = await api(path + op, body)
      if (op === 'push-preview') review(value)
      else {
        if (op === 'commit') describe('')
        report(value)
      }
    } catch (error) {
      const unknown = op === 'push' ? '推送结果未核验，请直接检查目标；不会自动重推' : '未取得结果，请核对本地与目标仓库；不会自动重试'
      fail(error instanceof Error && !(error instanceof TypeError) && !(error instanceof SyntaxError) ? error.message : unknown)
    } finally { wait(false) }
  }
  async function dismiss() {
    if (busy) return
    if (preview) await run('cancel-preview', { token: preview.token })
    close()
  }
  return <Modal title={'Git · ' + project.name} close={dismiss}>
    <div className="sb-editor project-git">
      <small>项目 #{project.id} · {project.path}</small>
      {busy && <p role="status">正在处理，请稍候…</p>}
      {error && <p role="alert">{error}</p>}
      {preview ? <>
        <h3>推送预览</h3>
        <div className="sb-origin">
          <strong>实际目标</strong><p><bdi dir="ltr">{preview.url}</bdi></p>
          <p>本地 <bdi dir="ltr">{preview.source}</bdi> → 远端 <bdi dir="ltr">{preview.target}</bdi></p>
          <p>远端基线：{preview.base ?? '不存在，将新建分支'}</p>
          <p>推送到：{preview.commit}</p>
        </div>
        <strong>待推提交 · {preview.pending.length} 条</strong>
        <pre>{preview.pending.join('\n')}</pre>
        <small>仅快进或新建分支。预览在 {new Date(preview.expires).toLocaleTimeString()} 失效。</small>
        <div className="sb-actions">
          <button onClick={() => run('cancel-preview', { token: preview.token })}>取消</button>
          <button className="primary" onClick={() => run('push', { token: preview.token })}>推送</button>
        </div>
      </> : <>
        <fieldset disabled={busy}>
          <div className="line">
            <button onClick={() => run('status', {})}>状态</button>
            <button onClick={() => run('diff', {})}>差异统计</button>
            <button onClick={() => run('log', {})}>提交历史</button>
          </div>
          <div className="line">
            <input className="flex" aria-label="提交说明" placeholder="提交说明" value={message} onChange={e => describe(e.target.value)} />
            <button disabled={!message.trim()} onClick={() => run('commit', { message })}>提交暂存区</button>
          </div>
          <small>抓取和拉取使用 origin 的同名分支。拉取会更新本机工作区。</small>
          <div className="line">
            <button onClick={() => run('fetch', {})}>抓取</button>
            <button onClick={() => run('pull', {})}>仅快进拉取</button>
          </div>
          <div className="line">
            <input className="flex" aria-label="推送目标分支" placeholder="目标分支短名，默认同名" value={target} onChange={e => select(e.target.value)}/>
            <button onClick={() => run('push-preview', { target })}>预览推送</button>
            <button onClick={() => run('push', { target })}>推送</button>
          </div>
        </fieldset>
        {result && <pre role={result.state === 'unverified' ? 'alert' : 'status'}>{output(result)}</pre>}
      </>}
    </div>
  </Modal>
}
