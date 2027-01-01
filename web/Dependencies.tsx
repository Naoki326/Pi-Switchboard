import { useState } from 'react'
import type { Desk, Task } from '../src/model.ts'
import type { Dependency, Input } from '../src/dependencies.ts'
import { api, Modal } from './forms.tsx'
import { activeRuns, attempt, deliveries, deliveryLabel, pendingSelections, runLabel, taskLink, time } from './work.ts'
import { isStage } from '../src/delivery-facts.ts'
import { queued, supervisionProgress } from '../src/progress.ts'

const kinds = { delivery: '成果交付', selection: '等我为这一步选版', version: '代码版本交付（作为起点）', acceptance: '用户验收通过', verification: '修复上线且原阻塞核查通过' }
const label = (t: Task) => `#${t.id} ${t.goal} · ${t.owner}`

function InputEditor({ sources }: { sources: Task[] }) {
  const [source, choose] = useState(sources[0].id)
  const [kind, setKind] = useState<Input['kind']>('delivery')
  const task = sources.find(t => t.id === source)!
  const verify = kind === 'verification'
  const runs = deliveries(task).filter(r => r.workRevision === task.workRevision && !isStage(r) && !r.rejectedAt && (!(kind === 'version' || verify) || r.revision))
  return <fieldset className="sb-origin">
    <label>前置工作<select name="source" value={source} onChange={e => choose(Number(e.target.value))}>
      {sources.map(t => <option key={t.id} value={t.id}>{label(t)}</option>)}
    </select></label>
    <label>等待条件<select name="kind" value={kind} onChange={e => setKind(e.target.value as Input['kind'])}>
      {Object.entries(kinds).map(([k, text]) => (!['version','verification'].includes(k) || task.projectId) && <option key={k} value={k}>{text}</option>)}
    </select></label>
    <label>指定交付<select key={source + kind} name="runId" required={verify}>
      <option value="">{verify ? '选择修复交付' : kind === 'acceptance' || kind === 'selection' ? '由我选定交付'  : '下一份符合条件的交付'}</option>
      {runs.map(r => <option key={r.id} value={r.id}>{attempt(task,r.id)}执行 · {r.executor} · {r.revision?.slice(0,12) || time(r.endedAt!)}</option>)}
    </select></label>
    {verify ? <label>原阻塞条件<input required name="condition" key={source} placeholder="例如：能够检出原交付" /></label>
      : <input type="hidden" name="condition" />}
    <label>只等指定接续步骤（可选）<input name="sourceStep" key={source} placeholder="填写前置步骤名称" /></label>
  </fieldset>
}

function Arrange({ task, desk, family, busy, submit }: { task: Task; desk: Desk; family: Task[]; busy: boolean; submit: (body: object) => void }) {
  const [requestId] = useState(() => crypto.randomUUID())
  const targets = family.filter(t => (t.id === task.id || t.parentTaskId === task.id) && !t.canceledAt && !t.closedAt)
  const [target, select] = useState(targets[0]?.id)
  const [count, setCount] = useState(1)
  const sources = family.filter(t => t.id !== target && !t.canceledAt)
  const selected = targets.find(t => t.id === target)
  if (!selected) return <p>工作状态已变化，请重新选择。</p>
  if (!sources.length) return <p>没有可等待的其他工作。</p>
  function save(data: FormData) {
    const inputs = data.getAll('source').map((value,i) => ({ source: Number(value), kind: data.getAll('kind')[i],
      condition: data.getAll('condition')[i] || undefined, runId: data.getAll('runId')[i] || undefined, sourceStep: data.getAll('sourceStep')[i] || undefined }))
    submit({ target, agentId: Number(data.get('agentId')), requestId, inputs, action: data.get('action'), step: data.get('step') })
  }
  return <form className="sb-editor" onSubmit={e => { e.preventDefault(); save(new FormData(e.currentTarget)) }}>
    <label>接续工作<select value={target} onChange={e => select(Number(e.target.value))}>
      {targets.map(t => <option key={t.id} value={t.id}>{label(t)}</option>)}
    </select></label>
    <label>步骤名称<input name="step" required placeholder="例如：联调" /></label>
    {Array.from({ length: count }, (_,i) => <InputEditor key={`${target}:${i}:${sources.map(t => t.id)}`} sources={sources} />)}
    <div className="line">
      <button type="button" onClick={() => setCount(count + 1)}>再等一份输入</button>
      {count > 1 && <button type="button" onClick={() => setCount(count - 1)}>移除最后一项</button>}
    </div>
    <label>接续执行者<select name="agentId" key={target} required defaultValue={selected.ownerAgentId ?? ''}>
      <option value="">选择成员</option>
      {desk.agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}{selected.ownerAgentId === agent.id && '（负责人）'}</option>)}
    </select></label>
    <label>满足后做什么<textarea name="action" required /></label>
    <small>条件全部满足后，指定成员自动执行这一步，不改变负责人。指定交付会作为材料带入，可选一份代码版本作为起点。其他步骤照常推进。</small>
    <button className="primary" disabled={busy}>保存安排</button>
  </form>
}

export function Dependencies({ desk, task, refresh }: { desk: Desk; task: Task; refresh: () => Promise<void> }) {
  const [open, show] = useState(false)
  const [busy, saving] = useState(false)
  const [error, fail] = useState('')
  const family = desk.tasks.filter(t => t.projectId === task.projectId && (t.parentTaskId ?? t.id) === (task.parentTaskId ?? task.id))
  const find = (id: number) => family.find(t => t.id === id)
  const choices = pendingSelections(task)
  const plans = [...choices, ...(task.dependencies ?? []).filter(plan => !choices.includes(plan))]
  if (family.length < 2 && !plans.length) return null
  const questions = family.filter(t => t.id !== task.id).flatMap(t => t.board.filter(b => b.kind === 'question' && !b.environmentResolvedAt &&
    !task.questionRefs?.some(q => q.id === b.id)))
  const live = family.flatMap(t => activeRuns(t).map(r => ({ t, r })))
  function pending(plan: Dependency) {
    if (plan.withdrawn) return false
    if (!plan.runId || live.some(({r}) => plan.attempts?.includes(r.id))) return true
    return find(plan.target)?.board.some(q => q.kind === 'question' && !q.continuationId && q.runId && plan.attempts?.includes(q.runId))
  }
  async function submit(body: object) {
    fail('')
    saving(true)
    try {
      await api(`/tasks/${task.id}/dependencies`, body)
      await refresh()
      show(false)
    } catch (e) { fail(String(e)) } finally { saving(false) }
  }
  return <section className="task-family dependencies" aria-label="等待与接续">
    <h2>等待与接续</h2>
    {plans.map(plan => {
      const target = find(plan.target)
      const attempts = target?.runs.filter(r => plan.attempts?.includes(r.id)) ?? []
      const run = attempts[0]
      const canChange = !plan.withdrawn && (plan.organizer === task.id || plan.target === task.id)
      const retry = plan.error || (run && ['failed','interrupted','stopped'].includes(run.status))
      return <div className="sb-origin" key={plan.id}>
        <strong>安排 {plan.id} · #{plan.target} {plan.step}</strong>{plan.retryOf && ` · 重试安排 ${plan.retryOf}`}
        <div>{time(plan.createdAt)} · 由 #{plan.organizer} 安排 · {plan.dispatchWithdrawn ? '交接后原派发已撤下' : `${plan.executor} 接续`}：{plan.action}</div>
        {plan.inputs.map((input,i) => {
          const source = find(input.source)
          const fact = input.matched ?? input.received
          const report = source?.runs.find(r => r.id === fact?.id)
          return <div key={i}>
            {input.matched ? '已取得' : plan.withdrawn ? '原等' : '等'} {source ? <a href={taskLink(source)}>{label(source)}</a> : `#${input.source}`} {input.sourceStep}{!input.selection && ` · ${kinds[input.kind]}`}
            {input.selection && <div>已为「{input.selection.purpose}」选定{source ? deliveryLabel(source, input.selection.runId) : '交付'} · {input.selection.submissionId.slice(0, 8)}</div>}
            {canChange && source && input.kind === 'selection' && !input.selection && !plan.error && <div>
              <strong>请为「{plan.step}」选择起点</strong>，{plan.dispatchWithdrawn ? '选定后由现任负责人重新安排。' : `条件满足后由${plan.executor}自动接续。`}
              {deliveries(source).filter(r => r.workRevision === source.workRevision && r.submission?.kind === 'formal' && !r.rejectedAt && (!input.runId || r.id === input.runId)).map(r =>
                <div key={r.id} className="line selection-option">
                  <a href={taskLink(source, r.id)}>{attempt(source, r.id)}执行 · {r.submission!.submitter} · {r.submission!.id.slice(0, 8)}<br />查看内容 ↗</a>
                  <button className="primary" disabled={busy} aria-label={`选${deliveryLabel(source, r.id)}用于${plan.step}`}
                    onClick={() => submit({ op: 'choose', planId: plan.id, inputIndex: i, runId: r.id, submissionId: r.submission!.id })}>选这版用于{plan.step}</button>
                </div>)}
            </div>}
            {input.condition && <div>原阻塞：{input.condition} · {input.matched ? '核查通过' : input.releaseId ? '已上线，待现场核查通过' : '等待指定修复上线'}</div>}
            {input.checks?.map((check,index) => <div key={index}>{time(check.at)} · {check.origin ? '执行 ' + check.origin.slice(0,8) : '我'} · 上线记录 {check.releaseId.slice(0,8)} · {check.passed ? '核查通过' : '仍受阻'}：{check.evidence}{check.next && ` · 下一步：${check.next}`}</div>)}
            {input.releaseId && canChange && !plan.runId && !plan.error && !input.matched && <form className="sb-editor" key={input.checks?.length ?? 0} onSubmit={e => {
              e.preventDefault()
              const data = new FormData(e.currentTarget)
              submit({ op: 'verify', planId: plan.id, inputIndex: i, releaseId: input.releaseId,
                passed: (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'passed', evidence: data.get('evidence'), next: data.get('next') })
            }}>
              <label>核查依据<input name="evidence" required /></label>
              <label>仍受阻时的下一步<input name="next" /></label>
              <div className="line"><button disabled={busy}>仍受阻</button><button disabled={busy} value="passed">核查通过</button></div>
            </form>}
            {source && report && fact && <div><a href={taskLink(source,fact.id)}>{time(fact.endedAt)} · {fact.executor} {runLabel(source,report)} {fact.revision?.slice(0,12)}</a>
              {!input.matched && ' · 尚不满足'}{fact.error && ` · ${fact.error}`}</div>}
          </div>
        })}
        {plan.cycle && <strong>相互等待：安排 {plan.cycle.join('、')}。可撤下重排，或先交样例。</strong>}
        {plan.satisfiedAt && <div>条件满足 · {time(plan.satisfiedAt)}</div>}
        {target && attempts.map(r => <div key={r.id}><a href={taskLink(target,r.id)}>启动 {time(r.startedAt)} · {runLabel(target,r)} · 查看执行</a></div>)}
        {plan.withdrawn && <div>已撤下 · {plan.withdrawn.reason} · {time(plan.withdrawn.at)}
          {plan.withdrawn.stopping.map(id => <div key={id}>已请求停止 {id.slice(0,8)} · {target?.runs.find(r => r.id === id)?.status === 'stopped' ? '已停止' : '请核对执行'}</div>)}</div>}
        {retry && <div>{run?.supervision ? supervisionProgress(run) : plan.error || run?.error} 请先核对已发生的操作，再决定是否重试。</div>}
        <div className="line">
          {canChange && pending(plan) &&
            <button disabled={busy} onClick={() => submit({ op: 'withdraw', planId: plan.id })}>撤下安排 {plan.id}</button>}
          {canChange && retry && plan.organizer === task.id && <button disabled={busy} onClick={() => submit({ op: 'retry', planId: plan.id, requestId: crypto.randomUUID() })}>重试安排 {plan.id}</button>}
        </div>
      </div>
    })}
    {!!plans.length && live.map(({t,r}) => <a key={r.id} className="task-relative" href={taskLink(t,r.id)}>{queued(r) ? '排队中' : '仍在进行'} · #{t.id} {r.executor} · {attempt(t,r.id)}</a>)}
    {task.questionRefs?.map(q => <div key={q.id}><a href={`#desk/${q.taskId}/${q.runId}`}>#{q.taskId} 原问题：{q.text}</a> · {q.answer ?? '待答复'}</div>)}
    <div className="line">
      {!task.canceledAt && !task.closedAt && family.length > 1 && <button onClick={() => { fail(''); show(true) }}>安排接续</button>}
      {plans.some(p => p.organizer === task.id && pending(p)) &&
        <button disabled={busy} onClick={() => submit({ op: 'pause' })}>暂停本工作安排的接续</button>}
    </div>
    {!!questions.length && <details><summary>引用原问题（不派发）</summary>
      {questions.map(q => <p key={q.id}>#{q.taskId} {q.text} <button disabled={busy} onClick={() => submit({ op: 'reference', target: task.id, questionId: q.id })}>引用问题 #{q.id}</button></p>)}
    </details>}
    {open ? <Modal title="安排接续" close={() => show(false)}>
      <Arrange task={task} desk={desk} family={family} busy={busy} submit={submit}/>
      {error && <div role="alert">{error}</div>}
    </Modal> : error && <div role="alert">{error}</div>}
  </section>
}
