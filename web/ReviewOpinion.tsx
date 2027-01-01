import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CheckCircle2 } from 'lucide-react'
import type { releaseOrigin } from '../src/release-origin.ts'
import type { Desk, RunSummary, Task } from '../src/model.ts'
import { selected } from '../src/choices.ts'
import { outstandingFeedback } from '../src/feedback-items.ts'
import { api, Assignment, initialAssignment, Modal } from './forms.tsx'
import { activeRuns, attempt, deliveries, taskLink, transferFor, waiting } from './work.ts'
import './review-opinion.css'

type Mode = 'modify' | 'reject'
type Receipt = { message: string; id?: string }
type Props = { task: Task; desk: Desk; run: RunSummary; remaining?: boolean; anchor?: import('../src/artifacts/contract.ts').Anchor; refresh: () => Promise<void>; close: () => void }

export function ReviewOpinion({ task, desk, run, remaining, anchor, refresh, close }: Props) {
  const targetRef = useRef<HTMLDivElement>(null)
  // Some phone keyboards shrink only the visual viewport, not the layout viewport.
  useLayoutEffect(() => {
    const viewport = window.visualViewport
    const dialog = targetRef.current?.closest('dialog')
    if (!viewport || !dialog) return
    const fit = () => {
      dialog.style.setProperty('--visible-height', `${viewport.height}px`)
      dialog.style.top = `${viewport.offsetTop}px`
      dialog.style.bottom = `${window.innerHeight - viewport.height - viewport.offsetTop}px`
    }
    fit()
    viewport.addEventListener('resize', fit)
    viewport.addEventListener('scroll', fit)
    return () => {
      viewport.removeEventListener('resize', fit)
      viewport.removeEventListener('scroll', fit)
    }
  }, [])
  // Touch users can check the edition and options before opening the keyboard.
  const focusText = typeof window !== 'undefined' && window.matchMedia('(pointer: fine)').matches
  // The parent holds the exact edition selected on open. Never follow the latest run or owner on poll.
  const transfer = transferFor(task)
  const [scope] = useState(() => ({ ownerChangeId: transfer?.id ?? null, projectId: task.projectId, revision: run.revision, remaining, anchor }))
  const selectedAnchor = remaining ? run.feedback?.anchor : scope.anchor
  const [sectionTitle, setSectionTitle] = useState(remaining ? run.feedback?.anchorTitle : undefined)
  useEffect(() => {
    if (!scope.anchor) return
    const { runId, sectionId } = scope.anchor
    let closed = false
    api(`/runs/${runId}/artifact/sections/${encodeURIComponent(sectionId)}?taskId=${task.id}`).then(
      section => { if (!closed) setSectionTitle(section.title) },
      () => { if (!closed) setSectionTitle('暂时无法读取片段标题') },
    )
    return () => { closed = true }
  }, [scope, task.id])
  const [assignment, assign] = useState(() => initialAssignment(task.ownerAgentId, transfer?.presetId))
  const [mode, choose] = useState<Mode>('modify')
  const [text, write] = useState(remaining ? run.rejectedAt ? '按原意见返修' : '补齐剩余项' : '')
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const [receipt, saved] = useState<Receipt>()
  const sending = useRef(false)
  const requests = useRef(new Map<string, string>())
  const current = deliveries(task).find(r => r.id === run.id && r.revision === run.revision)
  const project = desk.projects.find(p => p.id === task.projectId)
  const needsProject = run.access || run.revision
  // Only inspect a switch-time backup on demand. The POST repeats the check
  // against live state; this result never travels back as a grant.
  const inspectRelease = mode === 'modify' && current?.sourceProjectId === null && current.release?.status === 'succeeded' &&
    current.release.revision === run.revision && project && scope.projectId === task.projectId
  const [proof, setProof] = useState<ReturnType<typeof releaseOrigin>>()
  useEffect(() => {
    setProof(undefined)
    if (!inspectRelease) return
    let closed = false
    api(`/tasks/${task.id}/release-origin/${run.id}`).then(
      result => { if (!closed) setProof(result) },
      () => { if (!closed) setProof({ origin: 'unverified' }) },
    )
    return () => { closed = true }
  }, [inspectRelease, task.id, run.id, current?.release?.id])
  const verified = inspectRelease && proof?.origin === 'verified'
  const agent = desk.agents.find(a => a.id === assignment.agentId)
  const target = `${attempt(task, run.id)}成果 · ${run.executor}`
  const blocked = task.closedAt ? '工作已结束，请从选定版继续。'
    : activeRuns(task).length || task.reviews.some(r => r.status === 'running') ? '工作正在执行或等待协作，请结束后再提交。'
    : waiting(task).some(q => !q.answer) ? '工作还有待答复的问题，请先答复。'
    : !current ? '所选交付已变化，请重新打开成果。' : ''
  const key = JSON.stringify([mode, text, mode === 'modify' && assignment])
  // The desk may observe a successful return before the POST receipt reaches the browser.
  const verifyReturn = mode === 'reject' && current?.rejectedAt && requests.current.has(key)
  const cannotReject = run.workRevision !== task.workRevision ? '历史交付不能退回，可另行发起补充。'
    : !run.revision ? '这次成果没有代码版本，不能退回。'
    : current?.rejectedAt ? '此版已退回，仍可交给成员修改。' : ''
  const cannotModify = scope.ownerChangeId !== (transfer?.id ?? null) || scope.projectId !== task.projectId
    ? '负责人或项目已变更，请重新打开表单核对。'
    : needsProject && !project ? '此代码版本没有关联项目，无法从原代码树启动补充。'
    : inspectRelease && !proof ? '正在核对发布时的项目归属…'
    : inspectRelease && proof?.origin === 'backup-mismatch' && proof.mismatches?.length
      ? `历史目录未登记，发布备份核对不符：${proof.mismatches.join('、')}。${proof.registrationIssue ?? ''}不能接续原代码。`
    : inspectRelease && proof?.origin === 'backup-missing' ? '历史目录未登记，未找到该次发布的切换前备份，不能接续原代码。'
    : inspectRelease && !verified ? '历史目录未登记，未能核实发布时的项目归属，不能接续原代码。'
    : needsProject && !verified && current?.sourceProjectId == null ? '无法核实此版本的来源项目，请核对执行记录和项目登记。'
    : needsProject && !verified && current?.sourceProjectId !== task.projectId ? `此版本来自其他项目（来源 #${current?.sourceProjectId}，当前 #${task.projectId}），不能在当前项目接续原代码。`
    : !agent ? assignment.agentId ? '该成员已不可用，请重新选择执行者。' : '请先选择执行者。'
    : assignment.presetId && assignment.presetId !== 'base' && !selected(agent, assignment.presetId) ? '请重新选择预设。' : ''
  const unavailable = blocked || (mode === 'modify' ? cannotModify : verifyReturn ? '' : cannotReject)
  const submitLabel = verifyReturn ? '核对退回结果' : mode === 'reject' ? '确认退回' : '确认启动补充'
  const options = [
    { id: 'modify', title: agent ? `交给${agent.name}修改` : '选择执行者修改',
      hint: `${agent && agent.id === task.ownerAgentId ? '负责人接收' : task.ownerAgentId ? `负责人仍为${task.owner}，交回后由负责人核对` : '当前由你负责'}，提交后从此版启动一次补充执行。` },
    { id: 'reject', title: '退回重新交付', hint: cannotReject || '仅标记退回并记录原因，不自动执行。之后可从此版再交给负责人修改。' },
  ] as const

  async function submit() {
    if (!text.trim() || unavailable || sending.current) return
    sending.current = true
    setBusy(true)
    fail('')
    // Reuse the request on retry, even after switching away and back to this option.
    const requestId = requests.current.get(key) ?? crypto.randomUUID()
    requests.current.set(key, requestId)
    const path = `/tasks/${task.id}`
    try {
      if (mode === 'reject') {
        await api(path + '/reject', { requestId, runId: run.id, revision: run.revision, reason: text.trim() })
        saved({ message: '此版已退回，原因已记入黑板。未启动执行，可再次提出意见并交给成员修改。' })
      } else {
        const { id } = await api(path + '/runs', { ...assignment, question: text, sourceRunId: run.id, requestId, review: scope })
        saved({ id, message: `已将意见交给${agent!.name}，已启动一次补充执行。` })
      }
      void refresh()
    } catch (e) {
      sending.current = false
      fail(`未能确认提交结果，意见已保留。${e instanceof Error ? e.message : String(e)}`)
    } finally { setBusy(false) }
  }

  return <Modal title="提出意见" close={busy ? () => {} : close}>
    <div className="opinion-target" ref={targetRef}>
      <strong>{target}</strong><span className="cut" title={task.goal}>#{task.id} · {task.goal}</span>
      {mode === 'modify' && selectedAnchor && <small className="cut">{remaining ? '原意见片段' : '所选片段'} · {attempt(task, selectedAnchor.runId)} · {sectionTitle ?? '读取中…'}
        {selectedAnchor.range && selectedAnchor.range.kind !== 'asset' && ` · 第 ${selectedAnchor.range.startLine}–${selectedAnchor.range.endLine} 行`}</small>}
      {run.revision && <small>代码版本 <code>{run.revision}</code></small>}
    </div>
    {receipt ? <div className="opinion-receipt">
      <p role="status"><CheckCircle2/>{receipt.message}</p>
      <div className="line"><button onClick={close}>完成</button>
        {receipt.id && <button className="primary" onClick={() => { close(); location.hash = taskLink(task, receipt.id) }}>查看执行</button>}
      </div>
    </div> : <form className="opinion" onSubmit={e => { e.preventDefault(); void submit() }}>
      <fieldset disabled={busy || !!blocked}>
        {remaining ? <p>{run.rejectedAt ? '此版已退回，按原意见返修并重新核对。' :
          `从此版补齐剩余项：${outstandingFeedback(run).join('、')}。沿用原意见和已核实的结果。`}</p>
          : <label>你的意见<textarea data-initial-focus={focusText || undefined} required rows={3} value={text} onChange={e => write(e.target.value)}
            placeholder="哪些地方需要调整？多个问题请一行写一项。"/></label>}
        <div role="radiogroup" aria-label="处理方式">
          {options.map(({ id, title, hint }) => remaining && id === 'reject' ? null : <label key={id}>
            <input type="radio" name="mode" value={id} checked={mode === id} disabled={id === 'reject' && !!cannotReject}
              onChange={() => { choose(id); fail('') }}/>
            <span><strong>{title}</strong><small>{hint}</small></span>
          </label>)}
        </div>
        {mode === 'modify' && <>
          {project && <small>项目目录：{project.path}</small>}
          {verified && <small>{proof?.registration === 'earlier-switch' ? '已核实原执行目录当时登记在项目' : '已核实发布时同属项目'} #{task.projectId}，将从所选版本建立独立副本，保留原执行记录。</small>}
          <Assignment crew={task.crew} checkBy={task.ownerAgentId} agents={desk.agents} lab={desk.lab} value={assignment} onChange={assign}
            project={!!task.projectId} revision={cannotModify ? undefined : run.revision ?? (task.startDetached ? undefined : task.startFrom?.tree)}/>
        </>}
      </fieldset>
      {verifyReturn && !blocked ? <small>此版已退回。可核对本次请求，不会重复退回。</small>
        : (error || unavailable) && <div role="alert">{error || unavailable}</div>}
      <footer className="line">
        {mode === 'modify' && agent && <small>接收人：{agent.name} · 成员 #{agent.id}</small>}
        <button type="button" disabled={busy} onClick={close}>取消</button>
        <button className={mode === 'reject' ? 'danger' : 'primary'} disabled={busy || !!unavailable || !text.trim()}>
          {busy ? '提交中…' : submitLabel}
        </button>
      </footer>
    </form>}
  </Modal>
}
