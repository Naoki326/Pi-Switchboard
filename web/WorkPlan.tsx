import { useState } from 'react'
import type { Task } from '../src/model.ts'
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

export function WorkPlan({ task, refresh }: { task: Task; refresh: () => Promise<void> }) {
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
    <section className="task-family" aria-label="现行要求">
      <h2>现行要求</h2>
      {task.runs.length > 1 && <small>汇总本工作的执行和交付。证据只适用于链接所指的交付。</small>}
      {task.requirements?.map(item => <div key={item.key}>
        <Evidence item={item} taskId={task.id} />
        {task.board.filter(q => q.requirementDecision === item.decision).map(q =>
          <p key={q.id}>问题 #{q.id}：{q.text}<br />你的答复：{q.answer}</p>)}
        {item.sourceId === task.id && !task.acceptedAt && !task.canceledAt && <button aria-label={'修改 ' + item.text}
          onClick={() => { fail(''); edit(item) }}>修改</button>}
      </div>)}
    </section>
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
