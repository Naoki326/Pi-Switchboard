import { useState } from 'react'
import type { Anchor } from '../src/artifacts/contract.ts'
import type { ChildReview, Desk, OverallDelivery, RunSummary, Task } from '../src/model.ts'
import { api, Modal } from './forms.tsx'
import { attempt, deliveries, taskLink, time } from './work.ts'
import { isAdopted } from '../src/adoption-state.ts'
import './overall.css'

const labels = { full: '全部采用', part: '部分采用', supplement: '要求补充', replace: '另作安排' }

type InquiryProps = { run: RunSummary; open: (id: number) => void }

export function Inquiry({ run, open, anchor }: InquiryProps & { anchor?: Anchor }) {
  const [asking, show] = useState<{ anchor?: Anchor }>()
  if (run.agentDeleted && !asking) return <span>原交付人已删除，无法追问。</span>
  return <>
    <button onClick={() => show({ anchor })}>{run.overall ? '追问这份整体成果' : '追问这份成果'}</button>
    {asking && <InquiryForm run={run} open={open} anchor={asking.anchor} close={() => show(undefined)} />}
  </>
}

export function InquiryForm({ run, open, close, excerpt, anchor }: InquiryProps & { close: () => void; excerpt?: string; anchor?: Anchor }) {
  const [requestId] = useState(() => crypto.randomUUID())
  const [busy, saving] = useState(false)
  const [error, fail] = useState('')
  async function ask(form: HTMLFormElement) {
    if (busy) return
    const text = String(new FormData(form).get('question') ?? '')
    const question = excerpt && text.trim() ? `“${excerpt}”\n\n${text}` : text
    saving(true)
    try {
      const { id } = await api(`/tasks/${run.taskId}/inquiry`, { runId: run.id, requestId, question, anchor })
      if (!form.isConnected) return
      close()
      open(id)
    } catch (e) { fail(String(e)) } finally { saving(false) }
  }
  return <Modal title={`向${run.executor}追问`} close={close}>
    <form className="sb-editor" onSubmit={e => { e.preventDefault(); void ask(e.currentTarget) }}>
      <small>只讨论这份交付，不安排修改。{anchor && '将附上所选片段的原文。'}</small>
      {excerpt && <div className="ctx-quote">{excerpt}</div>}
      <label>追问内容<textarea name="question" required data-initial-focus /></label>
      {error && <div role="alert">{error}</div>}
      {run.agentDeleted && <span>原交付人已删除，无法追问。</span>}
      <button disabled={busy || run.agentDeleted}>发送追问</button>
    </form>
  </Modal>
}

function ReviewEntry({ child, review: r }: { child: Task; review: ChildReview }) {
  return <div>
    <a href={taskLink(child, r.runId)}>#{child.id} {child.goal} · {attempt(child, r.runId)}成果</a>
    <small>{r.requirement} · {labels[r.decision]} · {r.reviewer} · {time(r.createdAt)}{r.revision && ` · ${r.revision}`}</small>
    {r.content && <p>{r.content} · 用于{r.purpose}</p>}
    {!!r.paths.length && <small>采用文件：{r.paths.join('、')}</small>}
    <p>依据：{r.evidence}</p>
    {r.needsReview && <strong>当前影响：{r.needsReview}，需重核{r.requirement}</strong>}
  </div>
}

export function DeliveryBasis({ task, desk, basis }: { task: Task; desk: Desk; basis: OverallDelivery }) {
  const candidate = task.candidates?.find(c => c.id === basis.candidateId)
  return <section className="overall" aria-label="本次交付依据">
    <h2>{basis.gaps.length ? '阶段成果' : '整体交付'} · 本次依据</h2>
    {candidate && <div>整体候选 {candidate.tree} · {candidate.verification ? candidate.verification.code ? '联调失败' : '联调通过' : '未联调'}
      {candidate.verification && <p>{candidate.verification.command}{'\n'}{candidate.verification.output}</p>}
    </div>}
    {basis.gaps.map((gap, i) => <strong key={i}>缺口：{gap}</strong>)}
    {basis.checks.map((check, i) => check.evidence && <p key={i}>{check.requirement}：{check.evidence}
      {!task.overall?.items.some(item => item.id === check.requirementId) && <strong> · 要求版本已变化或待核实，需重核</strong>}
    </p>)}
    {basis.checks.flatMap(c => c.documents ?? []).map((doc, i) => doc.verifiedTree &&
      <p key={i}>已核实 {doc.path} · {doc.verifiedTree}：{doc.excerpt}</p>)}
    {basis.reviewIds.map(id => {
      const r = task.overall?.reviews.find(r => r.id === id)
      const child = desk.tasks.find(c => c.id === r?.childTaskId)
      if (!r || !child) return <small key={id}>复核 #{id} · 来源不在当前范围</small>
      return <ReviewEntry key={id} child={child} review={r} />
    })}
  </section>
}

export function Overall({ task, children, desk, refresh }: { task: Task; children: Task[]; desk: Desk; refresh: () => Promise<void> }) {
  const { items, reviewIds, reviews } = task.overall!
  const [target, choose] = useState<Task>()
  const [decision, set] = useState('full')
  const [error, fail] = useState('')
  const [busy, saving] = useState(false)
  async function send(route: string, data: object) {
    saving(true)
    fail('')
    try {
      await api('/tasks/' + route, data)
      await refresh()
      choose(undefined)
    } catch (e) { fail(String(e)) } finally { saving(false) }
  }
  function entry(r: ChildReview) {
    const child = desk.tasks.find(c => c.id === r.childTaskId)
    return child && <ReviewEntry key={r.id} child={child} review={r} />
  }
  const previous = reviews.filter(r => !reviewIds.includes(r.id))
  const latest = task.runs.find(r => r.id === (task.completion?.runId ?? task.acceptedRunId ?? task.runs[0]?.id) && r.workRevision === task.workRevision)?.overall
  return <section className="overall" aria-label="整体依据">
    <h2>整体依据</h2>
    <small>采用只说明选用了哪些内容，不代表集成、验收或上线。</small>
    {items.map(({ id, text: item }) => {
      const selected = reviews.filter(r => reviewIds.includes(r.id) && r.requirementId === id)
      const checks = latest?.checks.filter(c => c.requirementId === id) ?? []
      const covered = selected.some(isAdopted) ||
        checks.some(check => check.evidence && !check.gap)
      const missing = latest?.gaps.filter(g => g.startsWith(item + '：')) ?? []
      return <div key={id}>
        <strong>{item}{!covered && ' · 缺口：待提供依据'}</strong>
        {checks.map((c, i) => c.evidence && <p key={i}>交付依据：{c.evidence}</p>)}
        {missing.map((gap, i) => <small key={i}>该次交付缺口：{gap}</small>)}
        {selected.map(entry)}
      </div>
    })}
    {!!previous.length && <details><summary>历次复核</summary>{previous.map(entry)}</details>}
    {children.map(child => <div key={child.id}>
      {!child.closedAt && !child.canceledAt && <label><input type="checkbox" disabled={busy} checked={!!child.separateAcceptance}
        onChange={e => void send(`${child.id}/separate-acceptance`, { required: e.target.checked, workRevision: child.workRevision })} />单独验收 {child.goal}</label>}
      {!task.ownerAgentId && !task.closedAt && !task.canceledAt && !!deliveries(child).length &&
        <button onClick={() => { fail(''); set('full'); choose(child) }}>复核 {child.goal}</button>}
    </div>)}
    {!target && error && <div role="alert">{error}</div>}
    {target && <Modal title={`复核 ${target.goal}`} close={() => choose(undefined)}>
      <form className="sb-editor" onSubmit={e => {
        e.preventDefault()
        const { paths, ...data } = Object.fromEntries(new FormData(e.currentTarget))
        const requirement = items.find(item => item.id === data.requirementId)?.text
        void send(`${task.id}/child-review`, { ...data, requirement, paths: paths ? String(paths).split('\n').filter(Boolean) : [] })
      }}>
        <label>指定交付<select name="runId">{deliveries(target).map(run => <option key={run.id} value={run.id}>
          {attempt(target, run.id)} · {run.executor} · {time(run.startedAt)} {run.revision}
        </option>)}</select></label>
        <label>对应要求<select name="requirementId">{items.map(r => <option key={r.id} value={r.id}>
          {items.some(i => i.id !== r.id && i.text === r.text) ? `${r.text} · ${r.id}` : r.text}
        </option>)}</select></label>
        <label>处理方式<select name="decision" value={decision} onChange={e => set(e.target.value)}>
          {Object.entries(labels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select></label>
        {decision === 'full' || decision === 'part' ? <>
          <label>所用内容<textarea name="content" required /></label>
          <label>用途<input name="purpose" required /></label>
          {task.projectId && decision === 'part' && <label>采用的变更文件（相对路径，每行一个；只用结论可留空）<textarea name="paths" /></label>}
        </> : <small>记录原因和下一步，不自动启动执行。</small>}
        <label>复核依据<textarea name="evidence" required /></label>
        {error && <div role="alert">{error}</div>}
        <button disabled={busy}>记录复核</button>
      </form>
    </Modal>}
  </section>
}
