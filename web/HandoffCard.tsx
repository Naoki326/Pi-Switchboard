import { useLayoutEffect, useRef, useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import type { Brief, Handoff } from '../src/handoff.ts'
import type { Decision } from '../src/handoff-command.ts'
import type { Desk } from '../src/model.ts'
import { api } from './forms.tsx'
import { PresetPicker } from './selection.tsx'
import { summarize, taskLink } from './work.ts'

function Editor({ desk, value, change }: { desk: Desk; value: Brief; change: (brief: Brief) => void }) {
  const owner = desk.agents.find(a => a.id === value.ownerAgentId)
  const update = (patch: Partial<Brief>) => change({ ...value, ...patch })
  return <>
    <label>目标<textarea rows={2} maxLength={240} value={value.goal} onChange={e => update({ goal: e.target.value })}/></label>
    <label>背景<textarea rows={3} maxLength={2000} value={value.context} onChange={e => update({ context: e.target.value })}/></label>
    <label>验收要求<textarea rows={3} maxLength={1600} value={value.criteria} onChange={e => update({ criteria: e.target.value })}/></label>
    <label>项目<select value={value.projectId ?? ''} onChange={e => update({ projectId: Number(e.target.value) || null })}>
      <option value="">独立工作</option>
      {desk.projects.map(p => <option key={p.id} value={p.id}>{p.name} · 项目 #{p.id}</option>)}
    </select></label>
    <label>交办方式<select value={value.mode} onChange={e => update({ mode: e.target.value === 'start' ? 'start' : 'record' })}>
      <option value="start">转交并启动</option><option value="record">仅建档</option>
    </select></label>
    <label>{value.mode === 'record' ? '备选负责人（不转交）' : '负责人'}<select value={value.ownerAgentId} onChange={e => {
      const id = Number(e.target.value)
      update({ ownerAgentId: id, presetId: undefined, consultantIds: value.consultantIds.filter(n => n !== id), participantIds: value.participantIds.filter(n => n !== id) })
    }}>
      {!owner && <option disabled value={value.ownerAgentId}>请重选</option>}
      {desk.agents.map(a => <option key={a.id} value={a.id}>{a.name} · 成员 #{a.id}</option>)}
    </select></label>
    {value.mode === 'start' && <>
      <PresetPicker agent={owner} value={value.presetId} change={presetId => update({ presetId })}/>
      {(['participantIds', 'consultantIds'] as const).map(key => <div key={key}>
        <b>{key === 'participantIds' ? '持续参与' : '可咨询与分工'}</b>
        {desk.agents.filter(a => a.id !== value.ownerAgentId).map(a => <label className="handoff-member" key={a.id}>
          <input type="checkbox" checked={value[key].includes(a.id)} onChange={e => update({ [key]: e.target.checked ? [...value[key], a.id] : value[key].filter(n => n !== a.id) })}/>{a.name} · 成员 #{a.id}
        </label>)}
      </div>)}
    </>}
  </>
}

export function HandoffCard({ desk, card, mailId, agentId, active, sync }: {
  desk: Desk; card: Handoff; mailId: number; agentId: number; active: boolean; sync: () => void
}) {
  const [edit, setEdit] = useState<Brief>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const editing = !!edit
  useLayoutEffect(() => {
    if (editing) root.current?.scrollIntoView({ block: 'start' })
  }, [editing])
  const brief = card.brief
  async function decide(action: Decision | 'edit') {
    setBusy(true)
    setError('')
    try {
      await api(`/mail/${mailId}/handoff`, { agentId, action, revision: card.revision, brief: action === 'edit' ? edit : undefined })
      // Keep these controls locked until the persisted state arrives.
    } catch (e) {
      setError(String(e))
      setBusy(false)
    } finally { sync() }
  }
  if (card.taskId) {
    const task = desk.tasks.find(t => t.id === card.taskId)
    const state = task && summarize(task)
    const owner = task?.ownerAgentId && desk.agents.some(a => a.name === task.owner && a.id !== task.ownerAgentId)
      ? `${task.owner}（成员 #${task.ownerAgentId}）` : task?.owner
    return <a aria-live="polite" className="mail-work handoff-result" href={task ? taskLink(task) : `#desk/${card.taskId}`}>
      <strong>工作 #{card.taskId} · {task?.goal ?? brief.goal} <ArrowUpRight /></strong>
      <small>{card.status === 'record' ? '仅建档' : '已转交'} · {task ? `${owner} 负责 · ${state?.phase}` : '同步中…'}</small>
      {state && <span>{task?.runs[0]?.status === 'failed' && '执行失败 · '}{state.description}</span>}
    </a>
  }
  if (card.status !== 'pending') return <small>{card.status === 'cancel' ? '已取消交办' : '已有新消息，旧卡失效'} · 未建档</small>
  function modify() {
    const active = (id: number) => desk.agents.some(a => a.id === id)
    setEdit({ ...brief, participantIds: brief.participantIds.filter(active), consultantIds: brief.consultantIds.filter(active) })
  }
  const start = brief.mode === 'start'
  return <div ref={root} data-editing={editing} className="handoff-card" aria-label="待确认交办">
    <small>待确认 · 只共享以下内容，不公开私聊</small>
    {edit ? <Editor desk={desk} value={edit} change={setEdit}/> : <>
      <strong>{brief.goal}</strong>
      {brief.context && <span>背景 · {brief.context}</span>}
      <span>验收 · {brief.criteria}</span>
      <span>{card.project}{brief.projectId && ` #${brief.projectId} · 独立副本`} · {start ? `${card.owner} 负责` : '我负责'}</span>
      {start && <>
        <span>{card.preset} · {card.provider} / {card.model}</span>
        <span>持续参与：{card.participants.join('、') || '无'} · 可咨询与分工：{card.consultants.join('、') || '无'}</span>
        <small>自主推进{desk.lab ? '（模拟免费）' : '可能多次计费'} · 可回复「确认交办」</small>
      </>}
      <small>仅建档：我负责，不启动。{!start && '可回复「仅建档」'}</small>
    </>}
    {error && <div role="alert">{error}</div>}
    {active && <div className="handoff-actions">
      {edit ? <>
        <button disabled={busy} className="primary" onClick={() => decide('edit')}>保存修改</button>
        <button disabled={busy} onClick={() => { setEdit(undefined); setError('') }}>放弃修改</button>
      </> : <>
        {start && <button disabled={busy} className="primary" onClick={() => decide('start')}>交给{card.owner}推进</button>}
        <button disabled={busy} className={start ? '' : 'primary'} onClick={() => decide('record')}>仅建档</button>
        <button disabled={busy} onClick={modify}>修改</button>
        <button disabled={busy} onClick={() => decide('cancel')}>取消</button>
      </>}
    </div>}
  </div>
}
