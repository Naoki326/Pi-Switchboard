import { useRef, useState } from 'react'
import { ArrowUpRight, CheckCircle2 } from 'lucide-react'
import type { Mail } from '../src/mail.ts'
import type { Desk, RunSummary, Task } from '../src/model.ts'
import type { Scope, WorkCommand } from '../src/mail-control.ts'
import { releaseLabels, workActions, type Receipt, type WorkAction } from '../src/mail-work.ts'
import { runningServiceFor } from '../src/delivery-facts.ts'
import { queued, supervisionProgress } from '../src/progress.ts'
import { DeliveryFacts } from './DeliveryFacts.tsx'
import { useReport } from './history.tsx'
import { Report } from './Artifact.tsx'
import { api, Assignment, initialAssignment, Modal } from './forms.tsx'
import { activeRuns, advanceFrom, attempt, deliveries, mayResume, reopened, runLabel, summarize, taskLink, transferFor, waiting } from './work.ts'
import { RunChecks } from './RequirementChecks.tsx'

const ongoing = (task: Task) => [...activeRuns(task), ...task.reviews.filter(r => r.status === 'running')]
function decisionTargets(task: Task) {
  return deliveries(task).filter(r => r.workRevision === task.workRevision && !r.rejectedAt)
}
function options(task: Task): WorkAction[] {
  if (task.archivedAt) return ['restore']
  if (task.closedAt || task.canceledAt) return ['archive']
  const actions: WorkAction[] = []
  const questions = waiting(task)
  if (questions.some(q => !q.answer)) actions.push('answer')
  if (questions.some(q => q.answer)) actions.push('resume')
  if (ongoing(task).length) actions.push('stop')
  if (!actions.includes('stop') && !actions.includes('answer')) {
    const results = deliveries(task)
    const current = decisionTargets(task)
    if (current.length) actions.push('accept')
    if (results.length) actions.push('supplement', 'review')
    if (current.some(r => r.revision)) actions.push('reject')
    if (task.ownerAgentId) actions.push('start')
    actions.push('delegate')
  }
  return [...actions, 'transfer', 'archive']
}

function suggestion(mail: Mail, task: Task) {
  const action = mail.work?.action
  if (action === 'resume' && !mail.question.includes('答复') && !options(task).includes('resume')) return 'start'
  return action
}

function Delivery({ run, task, onInquiry }: { run: RunSummary; task: Task; onInquiry: (id: number) => void }) {
  const [open, setOpen] = useState(false)
  const report = useReport(open ? run : undefined)
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{attempt(task, run.id)} · {run.executor} · {run.revision?.slice(0, 12) ?? '报告'}
      {run.rejectedAt ? ' · 已退回' : task.acceptances?.some(a => a.runId === run.id) ? ' · 已验收' : ''}</summary>
    {report.data ? <Report run={run} data={report.data} asked={false} task={task} onInquiry={onInquiry}/> : report.error ?
      <button type="button" onClick={report.reload}>重新读取交付</button> : <small>正在读取…</small>}
  </details>
}

export function MailWork({ task, mail, desk, sync, active, focus, onInquiry }: {
  task: Task; mail: Mail; desk: Desk; sync: () => void; active: boolean; focus?: () => void; onInquiry: (id: number) => void
}) {
  const [scope, show] = useState<Scope>()
  const [loading, load] = useState(false)
  const [error, fail] = useState('')
  const [saved, save] = useState<Receipt>()
  const receipt = saved ?? mail.work?.receipts?.find(r => r.taskId === task.id)
  const path = `/mail/${mail.id}/work/${task.id}`
  const action = suggestion(mail, task)
  const phase = summarize(task)
  const latest = task.runs.flatMap(r => r.release ? [{ ...r.release, runId: r.id }] : [])
    .sort((a,b) => b.updatedAt.localeCompare(a.updatedAt))[0]
  const live = runningServiceFor(task)
  const project = desk.projects.find(p => p.id === task.projectId)?.name ?? '独立工作'
  const owner = task.ownerAgentId && desk.agents.find(a => a.id === task.ownerAgentId)
  const candidate = mail.work?.candidates && !receipt
  const progress = task.board.findLast(entry => entry.kind !== 'question')
  async function open() {
    fail(''); load(true)
    try { show(await api(path)) } catch (e) { fail(String(e)) } finally { load(false) }
  }
  return <div className="mail-control">
    <a className="mail-work" href={taskLink(task)}>
      <strong>工作 #{task.id} · {task.goal} <ArrowUpRight /></strong>
      <small>{project} · 负责人：{task.owner}{task.archivedAt && ' · 已归档'}</small>
      <small>当前：{phase.phase}{reopened(task) && ' · 已选起点，尚未执行'}</small>
      <small>下一步：{phase.description}</small>
      <small>{latest ? `发布记录：${attempt(task, latest.runId)}成果 · ${latest.rollbackId && latest.status === 'succeeded'
        ? '已回退服务' : releaseLabels[latest.status]}` : '本工作没有上线记录'}</small>
      {live ? <small>当前运行：{live.version.slice(0, 12)} · 工作 #{live.taskId} 切换</small>
        : latest && <small>版本关系待核实</small>}
    </a>
    {!candidate && <>
      <DeliveryFacts task={task} desk={desk} />
      {receipt && <strong role="status"><CheckCircle2 size={16}/> {receipt.message}</strong>}
      {receipt?.runs?.map(id => {
        const run = [...task.runs, ...task.reviews].find(r => r.id === id)
        if (!run) return null
        const detail = supervisionProgress(run) || [run.parentRunId && run.output, run.error].filter(Boolean).join('：')
        return <small key={id}>{run.executor} · {id.slice(0, 8)} · {runLabel(task, run)}{detail && `：${detail}`}</small>
      })}
      {ongoing(task).map(r => <small key={r.id}>{r.executor} · {r.id.slice(0, 8)} · {(!queued(r) && !r.supervision && r.lastActivity) || runLabel(task, r)}</small>)}
      {progress && <details><summary>最近进展 · {progress.author}</summary><p>{progress.text}</p></details>}
      {waiting(task).map(q => <span key={q.id}>问题 #{q.id} · {q.author}：{q.text}{q.answer && `（已答复：${q.answer}，可继续）`}</span>)}
      {deliveries(task).length > 0 && <details><summary>查看交付 · {deliveries(task).length} 份</summary>
        {deliveries(task).map(r => <Delivery key={r.id} run={r} task={task} onInquiry={onInquiry}/>)}
      </details>}
    </>}
    {active && !receipt && mail.work && <div className="line">
      <button disabled={loading} type="button" onClick={open}>{action ? `核对${workActions[action]}` : '处理工作'} #{task.id}</button>
      {focus && <button type="button" onClick={focus}>只看这项</button>}
    </div>}
    {active && owner && owner.id !== mail.agentId && /上线|发布|部署|冲突/.test(mail.question) &&
      <a href={`#mail/new/${owner.id}`}>找负责人{owner.name}确认上线（不自动发送）</a>}
    {active && receipt && <small>继续处理可直接追问，例如“现在进度如何？”</small>}
    {error && <div role="alert">{error}</div>}
    {scope && <ControlDialog scope={scope} lab={desk.lab} mail={mail} close={() => show(undefined)}
      submit={async command => {
        const result = await api(path, { agentId: mail.agentId, stamp: scope.stamp, command })
        save(result); show(undefined); sync()
      }}/>}
  </div>
}

function ControlDialog({ scope, mail, lab, close, submit }: {
  scope: Scope; mail: Mail; lab: boolean; close: () => void; submit: (cmd: WorkCommand) => Promise<void>
}) {
  const { task, agents, project } = scope
  const actions = options(task)
  const suggested = suggestion(mail, task)
  const [mode, choose] = useState<WorkAction | ''>(suggested && actions.includes(suggested) ? suggested : '')
  const [error, fail] = useState('')
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  async function confirm(cmd: WorkCommand) {
    if (lock.current) return
    lock.current = true; setBusy(true); fail('')
    try { await submit(cmd) } catch (e) {
      fail(`未能确认结果，内容已保留。${String(e)}`); lock.current = false; setBusy(false)
    }
  }
  return <Modal title="核对工作操作" close={busy ? () => {} : close}>
    <div className="sb-editor mail-check">
      <div className="sb-origin"><strong>#{task.id} · {task.goal}</strong><br/>{project} · 负责人：{task.owner}
        {task.ownerAgentId && `（成员 #${task.ownerAgentId}）`} · {task.archivedAt ? '已归档' : summarize(task).phase}</div>
      {suggested && !actions.includes(suggested) && <small>当前不能{workActions[suggested]}。{!task.ownerAgentId && suggested === 'start' ? '请先转交负责人，或选择分工委派。' : '可选择下列操作。'}</small>}
      <label>处理方式<select value={mode} disabled={busy} onChange={e => { choose(e.target.value as WorkAction); fail('') }}>
        <option value="">请选择操作</option>
        {actions.map(a => <option key={a} value={a}>{workActions[a]}</option>)}
      </select></label>
      {mode && <Fields key={mode} mode={mode} mail={mail} task={task} agents={agents} lab={lab} busy={busy} error={error} confirm={confirm} close={close}/>}
    </div>
  </Modal>
}

function targetDelivery(mode: WorkAction) {
  return ['review','supplement','accept','reject'].includes(mode)
}

function Fields({ mode, mail, task, agents, lab, busy, error, confirm, close }: {
  mode: WorkAction; mail: Mail; task: Task; agents: Desk['agents']; lab: boolean; busy: boolean; error: string
  confirm: (cmd: WorkCommand) => void; close: () => void
}) {
  const transfer = transferFor(task)
  const named = agents.filter(a => mail.question.split(/[:：]/)[0].includes(a.name))
  const given = named.length === 1 ? named[0].id : null
  const who = mode === 'start' ? task.ownerAgentId : given ?? (mode === 'supplement' ? task.ownerAgentId : null)
  const [assignment, assign] = useState(initialAssignment(who, who === task.ownerAgentId ? transfer?.presetId : null))
  const proposed = mode === mail.work?.action && mail.work.ids.length === 1
    ? mail.question.match(/[:：]([^\n]+)$/)?.[1].trim() ?? '' : ''
  const [delegates, delegate] = useState([{ ...assignment, text: proposed }])
  const [consultants, allow] = useState(() => task.crew?.members.map(m => m.agentId)
    .filter(id => id !== task.ownerAgentId && agents.some(a => a.id === id)) ?? [])
  const [owner, setOwner] = useState(given && given !== task.ownerAgentId ? String(given) : '')
  const [resume, setResume] = useState(false)
  const [text, write] = useState(mode === 'transfer' ? '' : proposed)
  const questions = waiting(task).filter(q => (!mail.work?.questionId || mail.work.questionId === q.id) && (mode === 'resume' ? q.answer : !q.answer))
  const [questionId, pickQuestion] = useState(questions.length === 1 ? questions[0].id : 0)
  const question = questions.find(q => q.id === questionId)
  const origin = task.runs.find(r => r.id === question?.runId)
  const running = mode === 'stop'
  const prior = mode === 'start' ? advanceFrom(task) : undefined
  const runs = running ? ongoing(task) : mode === 'accept' ? decisionTargets(task)
    : mode === 'reject' ? decisionTargets(task).filter(r => r.revision) : deliveries(task)
  const prefix = mail.question.split(/[:：]/)[0].match(/\b[a-f0-9]{7,40}\b/i)?.[0].toLowerCase()
  const matches = prefix ? runs.filter(r => (running ? r.id : r.revision)?.startsWith(prefix)) : runs
  const [runId, pickRun] = useState(matches.length === 1 ? matches[0].id : '')
  const run = runs.find(r => r.id === runId)
  const report = useReport(targetDelivery(mode) ? run : undefined)
  const target = running || targetDelivery(mode)
  const reply = mode === 'answer' || mode === 'resume'
  const executor = ['start','review','supplement'].includes(mode)
  const labels = { transfer: '公开交接说明（可选）', answer: '公开答复', supplement: '交给执行者的补充要求', review: '公开复核问题', reject: '公开退回原因' }
  const label = labels[mode as keyof typeof labels]
  const blocked = (target && !run) || (targetDelivery(mode) && !report.data) || (reply && !question) || (executor && !assignment.agentId) ||
    (mode === 'transfer' && !owner) || (mode === 'delegate' && delegates.some(a => !a.agentId || !a.text.trim())) ||
    (label && mode !== 'transfer' && !text.trim()) || (mode === 'review' && assignment.agentId === run?.agentId)
  function command(): WorkCommand {
    const action = mode
    const agent = { ...assignment, agentId: assignment.agentId! }
    const source = { runId, revision: run?.revision ?? null }
    switch (action) {
      case 'start': return { action, ...agent, consultantIds: consultants }
      case 'transfer': return { action, ownerAgentId: Number(owner) || null, note: text }
      case 'delegate': return { action, assignments: delegates.map(a => ({ ...a, agentId: a.agentId! })) }
      case 'stop': return { action, runId }
      case 'answer': return { action, questionId, text, resume }
      case 'resume': return { action, questionId }
      case 'review': case 'supplement': return { action, ...agent, ...source, text }
      case 'reject': return { action, ...source, text }
      case 'accept': return { action, ...source }
      case 'archive': case 'restore': return { action }
    }
  }
  const people = agents.map(a => ({ ...a, name: `${a.name} (#${a.id})` }))
  return <form className="sb-editor" onSubmit={e => { e.preventDefault(); if (!blocked) confirm(command()) }}>
    <fieldset disabled={busy}>
      {target && <>
        <label>{running ? '指定执行' : '指定交付'}<select value={runId} required onChange={e => pickRun(e.target.value)}>
          <option value="">请核对并选择</option>
          {runs.map(r => <option key={r.id} value={r.id}>{r.parentRunId ? '协作' : attempt(task, r.id)} · {r.executor} · {r.id.slice(0, 8)} {r.revision?.slice(0, 12)}</option>)}
        </select></label>
        {run && <div className="sb-origin">{run.executor} · {runLabel(task, run)} · {run.id}<br/>{run.revision && <>版本 {run.revision}<br/></>}{running ? !queued(run) && !run.supervision && run.lastActivity : run.output}</div>}
        {run && !running && <>
          {report.data && <details><summary>核对全文与版本差异</summary><p>{report.data.output}</p>
            {report.data.changes && <pre>{report.data.changes.patch}</pre>}
          </details>}
          {report.error && <div role="alert">{report.error}</div>}
        </>}
        {running && <small>停止主执行会一并停止关联协作，不影响其他独立委派。</small>}
        {run && (mode === 'accept' || mode === 'review') && <RunChecks task={task} run={run} />}
        {mode === 'accept' && <small>仅验收选定成果，不归档、不上线。</small>}
        {mode === 'reject' && <small>此版本将标记退回，不自动启动补充。</small>}
      </>}
      {reply && <>
        {!questions.length && <small>指定问题已处理或不属于这项工作，请重新查找。</small>}
        <label>指定问题<select required value={questionId} onChange={e => { pickQuestion(Number(e.target.value)); setResume(false); write('') }}>
          <option value={0}>请选择</option>{questions.map(q => <option key={q.id} value={q.id}>#{q.id} · {q.author} · {q.text}</option>)}
        </select></label>
        {question && <div className="sb-origin">{question.text}{question.answer && <p>已答复：{question.answer}</p>}</div>}
      </>}
      {mode === 'transfer' && <>
        <label>新负责人<select required value={owner} onChange={e => setOwner(e.target.value)}>
          <option value="">请选择</option>{task.ownerAgentId && <option value="0">我（接回）</option>}
          {people.filter(a => a.id !== task.ownerAgentId).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select></label>
        <small>将停止原负责人的推进及关联协作，不启动新执行，不转移会话或授权。</small>
      </>}
      {label && <label>{label}<textarea rows={3} value={text} onChange={e => write(e.target.value)}/></label>}
      {mode === 'answer' && origin && (mayResume(task, origin) ? <label className="line"><input type="checkbox" checked={resume} onChange={e => setResume(e.target.checked)}/>答复后继续执行</label> : <small>原授权已失效，只能记录答复。</small>)}
      {(mode === 'resume' || resume) && origin && <small>由{origin.executor}沿用提问时的模型、协作与文件范围继续。{lab ? '模拟演练。' : '可能产生费用。'}</small>}
      {mode === 'start' && <>
        <strong>由{task.owner}推进 · {prior ? `接续${attempt(task, prior.id)}${prior.submission?.kind === 'stage' ? '阶段稿（有缺口）' : '成果'} · ${(prior.revision ?? prior.id).slice(0, 12)}` : '无交付起点'}</strong>
        <div>{task.crew ? `本轮协作 · ${task.crew.name}` : '本轮允许负责人咨询、分工（默认不授权其他成员）'}
          {people.filter(a => a.id !== task.ownerAgentId).map(a => <label className="line" key={a.id}><input type="checkbox" checked={consultants.includes(a.id)}
            onChange={e => allow(e.target.checked ? [...consultants, a.id] : consultants.filter(id => id !== a.id))}/>{a.name}</label>)}
        </div>
      </>}
      {executor && <Assignment agents={people.filter(a => mode === 'start' ? consultants.includes(a.id) || a.id === task.ownerAgentId : mode !== 'review' || a.id !== run?.agentId)}
        lab={lab} project={mode === 'review' ? !!run?.cwd : !!task.projectId} advancing={mode === 'start' ? task.participantIds : undefined}
        value={assignment} onChange={assign} revision={mode === 'start' ? prior?.revision : run?.revision}/>}
      {mode === 'review' && <small>请选交付者以外的成员。复核意见署名公开，不替换交付、不授予分工权限。</small>}
      {mode === 'delegate' && <>
        <small>各自独立执行，不改变负责人。仅发送下列分工及工作材料。</small>
        {delegates.map((a, i) => <div className="sb-editor" key={i}>
          <Assignment agents={people} lab={lab} project={!!task.projectId} value={a} onChange={v => delegate(delegates.map((d, j) => i === j ? { ...d, ...v } : d))}/>
          <label>分工 {i+1}<textarea rows={2} value={a.text} onChange={e => delegate(delegates.map((d, j) => i === j ? { ...d, text: e.target.value } : d))}/></label>
          {i > 0 && <button type="button" onClick={() => delegate(delegates.filter((_, j) => i !== j))}>移除分工</button>}
        </div>)}
        {delegates.length < agents.length && <button type="button" onClick={() => delegate([...delegates, { ...initialAssignment(null), text: '' }])}>增加分工</button>}
      </>}
      {mode === 'archive' && <small>归档不代表验收，也不会停止执行。</small>}
      {mode === 'restore' && <small>移出归档，不会自动继续执行。</small>}
      <small>仅提交以上选定内容，私聊记录不写入工作。</small>
    </fieldset>
    {error && <div role="alert">{error}</div>}
    <footer className="line"><button type="button" onClick={close} disabled={busy}>取消</button>
      <button className="primary" disabled={busy || blocked}>{busy ? '正在提交…' : '确认' + (mode === 'answer' ? resume ? '答复并继续' : '仅记录答复' : workActions[mode])}</button>
    </footer>
  </form>
}
