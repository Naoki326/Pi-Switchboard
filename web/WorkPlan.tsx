import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { RunSummary, Task } from '../src/model.ts'
import { checkStatus, requirementChecks, type RequirementCheck } from '../src/requirement-checks.ts'
import { attempt, taskLink } from './work.ts'
import './requirements.css'
import type { Requirement } from '../src/requirements.ts'
import { api, Modal } from './forms.tsx'

function Evidence({ item, taskId }: { item: Requirement; taskId: number }) {
  const { receipt, proof, previous, decision, sourceId, original, text, stale } = item
  return <>
    <div>{text || '要求已取消'} · {proof ? '成果已证明' : receipt ? '执行已获得' : '已记录'}{text && stale && ' · 待核对'}</div>
    <small>工作 #{sourceId}{decision ? ` · 决定 #${decision} · 原要求：${original}` : ' · 原始交代'}
      {receipt && <> · <a href={`#desk/${taskId}/${receipt}`}>执行记录</a></>}
    </small>
    {previous && <p>旧版依据（不证明新要求）· {previous.reviewer}：{previous.reason} · <a href={`#desk/${taskId}/${previous.runId}`}>原交付</a>「{previous.quote}」</p>}
    {proof && <p>{proof.reviewer} 复核：{proof.reason} · <a href={`#desk/${taskId}/${proof.runId}`}>交付证据</a>「{proof.quote}」</p>}
  </>
}

function RequirementRow({ task, item, run, check, edit }: {
  task: Task; item: Requirement; run?: RunSummary; check?: RequirementCheck; edit: () => void
}) {
  const [panel, show] = useState<'history' | 'proof'>()
  const owned = item.sourceId === task.id
  const history = task.board.filter(entry => entry.requirementKey === item.key)
  const status = check?.proof ? '成果已证明' : !check?.received ? '未确认收到' : task.completion ? '暂无单项复核证据' : '待核对'
  const toggle = (value: 'history' | 'proof') => show(panel === value ? undefined : value)
  return <li className="req-row" data-context-section="requirements" data-context-label={`现行要求 · ${item.key}${item.decision ? ` · 决定 #${item.decision}` : ''}`}>
    <button className="req-title" aria-expanded={panel === 'history'} onClick={() => toggle('history')}>
      <ChevronDown />{item.text || <del>{item.original}</del>}
    </button>
    {check ? <button className="req-status" data-verified={!!check.proof} aria-expanded={panel === 'proof'}
      onClick={() => toggle('proof')}>{status}<ChevronDown /></button>
      : <small className="req-status">{item.text ? '已记录' : '已取消'}</small>}
    {owned && !task.closedAt && !task.canceledAt &&
      <button className="req-edit" aria-label={'修改 ' + item.text} onClick={edit}>修改</button>}
    {panel === 'history' && <div className="req-more">
      <strong>原始交代 · 工作 #{item.sourceId}</strong>
      <p>{item.original}</p>
      {history.map(change => {
        const question = task.board.find(q => q.requirementDecision === change.id)
        return <div key={change.id}>
          <p>决定 #{change.id} · {change.text}</p>
          {question && <p>问题 #{question.id}：{question.text}<br />你的答复：{question.answer}</p>}
        </div>
      })}
      {!owned && <a href={`#desk/${item.sourceId}`}>查看来源工作{item.decision ? ` · 决定 #${item.decision}` : ''}</a>}
      {item.proof && item.proof.runId !== run?.id &&
        <a href={taskLink(task, item.proof.runId)}>另有交付证据 · {attempt(task, item.proof.runId)}执行</a>}
    </div>}
    {panel === 'proof' && check && run && <div className="req-more">
      <strong>{attempt(task, run.id)}执行 · {task.completion ? status : checkStatus(check)}</strong>
      {check.proof && <p>{check.proof.reviewer} 复核：{check.proof.reason} · 「{check.proof.quote}」</p>}
      {check.previous && <p>旧版依据（不证明新要求）：{check.previous.reviewer} · {check.previous.reason} · 「{check.previous.quote}」</p>}
      {check.received && !check.proof && <p>本次执行已收到要求，尚无复核证据。</p>}
    </div>}
  </li>
}

export function WorkPlan({ task, run, delivery, refresh }: {
  task: Task; run?: RunSummary; delivery?: boolean; refresh: () => Promise<void>
}) {
  const heading = task.completion ? '现行要求' : '要求与验收'
  const items = task.requirements ?? []
  const checks = new Map(run ? requirementChecks(items, run.requirementReceipts ?? []).map(c => [c.key, c]) : [])
  const [editing, edit] = useState<Requirement>()
  const [error, fail] = useState('')
  async function change(item: Requirement, text: string) {
    try {
      await api(`/tasks/${task.id}/requirements`, { key: item.key, decision: item.decision, text })
      await refresh()
      edit(undefined)
    } catch (e) { fail(String(e)) }
  }
  return <div className="work-plan">
    {task.planOrigin && <p>
      <a href={`#desk/${task.planOrigin.sourceId}`}>{task.planOrigin.promotedRun ? '提升自' : '来源'}工作 #{task.planOrigin.sourceId}</a>
      {task.planOrigin.executor && ` · ${task.planOrigin.executor} 调查`}
    </p>}
    {!!task.plans?.length && <section className="task-family" aria-label="拆分安排">
      <h2>拆分安排</h2>
      {task.plans.map(p => <div key={p.planId}>
        <p><strong>{p.taskId ? <a href={`#desk/${p.taskId}`}>{p.goal}</a> : p.goal} · {p.owner}</strong><br />
          <small>{[...p.history, p.execution].filter(Boolean).join(' → ')}</small></p>
        {p.taskId && p.requirements.map(i => <Evidence key={i.key} taskId={p.taskId!} item={i} />)}
      </div>)}
    </section>}
    {!!items.length && <section className="task-family req-list" data-completed={!!task.completion} aria-label={heading} data-context-section="requirements" data-context-label="现行要求与验收标准">
      <header>
        <h2>{heading}</h2>
        {run && <small>{attempt(task, run.id)}执行{delivery && '的交付'} · {run.executor}</small>}
      </header>
      {task.completion && <small>单项证据供查阅，无需你逐项验收。</small>}
      <ul>{items.map(item => <RequirementRow key={`${item.key}:${item.decision}:${run?.id}`}
        task={task} item={item} run={run} check={checks.get(item.key)} edit={() => { fail(''); edit(item) }} />)}</ul>
    </section>}
    {editing && <Modal title="改变要求" close={() => edit(undefined)}>
      <form className="sb-editor" onSubmit={e => { e.preventDefault(); void change(editing, String(new FormData(e.currentTarget).get('text'))) }}>
        <small>替换本条要求，相关工作同步更新。不会自动启动执行。</small>
        <label>新要求<textarea name="text" required defaultValue={editing.text} /></label>
        {error && <div role="alert">{error}</div>}
        <button className="primary">记录变更</button>
        {editing.key !== `${task.id}:0` && editing.text && <button type="button" onClick={() => void change(editing, '')}>取消此项要求</button>}
      </form>
    </Modal>}
  </div>
}
