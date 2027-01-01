import { useState } from 'react'
import { ArrowRightLeft, CornerUpLeft, Play, UserRound, UsersRound } from 'lucide-react'
import type { Desk, Task } from '../src/model.ts'
import { PresetPicker } from './selection.tsx'
import { Avatar } from './avatar.tsx'
import { api, Modal } from './forms.tsx'
import { activeRuns, awaitingTeam, deliveries, mailStatus, runLabel, statuses, taskLink, transferFor, waiting } from './work.ts'
import { awaitingChildren, queued } from '../src/progress.ts'
import './responsibility.css'

type Props = { desk: Desk; task: Task; refresh: () => Promise<void> }

export function Responsibility({ desk, task, refresh, advance, selecting }: Props & { selecting: boolean; advance: (agentId: number, transferId: number) => void }) {
  const [editing, edit] = useState<'team' | 'takeback'>()
  const owner = task.ownerAgentId
  const participants = desk.agents.filter(a => task.participantIds.includes(a.id))
  const transfer = transferFor(task)
  const live = activeRuns(task).length > 0
  const pending = waiting(task).length > 0
  const current = task.runs.find(r => r.workRevision === task.workRevision && r.transferId === transfer?.id)
  const delivered = current && deliveries(task).includes(current)
  const deleted = owner !== null && !desk.agents.some(a => a.id === owner)
  const open = !task.closedAt && !task.canceledAt
  const editable = open && (desk.agents.length > 0 || deleted)
  return <section className="responsibility" aria-label="工作责任">
    <div className="line">
      {owner ? <Avatar id={owner} size={38} /> : <i><UserRound /></i>}
      <div className="flex">
        <strong>{task.owner}负责</strong>
        {deleted && open && <small>该成员已删除，请接回或转交工作</small>}
        {owner && !deleted && !current && open && <small>已交接，尚未启动推进</small>}
        {!owner && open && <small>{transfer ? '已接回，下一步由你安排' : '可以委派调查，也可以交给同事负责'}</small>}
      </div>
      {editable && <div className="line team-actions">
        {desk.agents.length > 0 && <button onClick={() => edit('team')}><ArrowRightLeft />转交与参与</button>}
        {owner && <button onClick={() => edit('takeback')}><CornerUpLeft />接回工作</button>}
      </div>}
    </div>
    {task.crew && <details className="handover-note">
      <summary>交办团队 · {task.crew.name}</summary>
      {task.crew.members.map(({ agentId, duty }) => <div key={agentId}>
        {desk.agents.find(a => a.id === agentId)?.name ?? `已离职成员 #${agentId}`}{duty && ' · ' + duty}
      </div>)}
      {task.crew.habit && <div>协作习惯 · {task.crew.habit}</div>}
    </details>}
    {participants.length > 0 && <div className="line roster">
      <small><UsersRound /> 持续参与</small>
      {participants.map(a => <span key={a.id}><Avatar id={a.id} size={23} />{a.name}</span>)}
    </div>}
    {transfer?.note && (transfer.note.length > 200
      ? <details className="handover-note"><summary>交接说明</summary>{transfer.note}</details>
      : <div className="handover-note">交接说明 · {transfer.note}</div>)}
    <Rounds task={task} />
    {editable && owner && !deleted && transfer && !pending && !live && <div className="line kickoff">
      <small className="flex">{selecting ? '选版只影响约定的步骤，其他工作可继续推进。' : delivered ? '可复核本次成果，或再推进一轮。' : '启动前选择可协作的同事。需要你决定时会暂停。'}</small>
      <button className={delivered || selecting ? '' : 'primary'} onClick={() => advance(owner, transfer.id)}><Play />请{task.owner}推进</button>
    </div>}
    {editing && <TeamDialog desk={desk} task={task} refresh={refresh} takeback={editing === 'takeback'} close={() => edit(undefined)} />}
  </section>
}

function Rounds({ task }: { task: Task }) {
  const rounds = task.runs.filter(r => r.nextStep)
  if (!rounds.length) return null
  const pending = rounds.find(r => awaitingTeam(task, r))
  return <details className="rounds" key={String(!!pending)} open={!!pending}>
    <summary>协作过程 · {rounds.length} 轮{pending && ` · ${runLabel(task, pending)}`}</summary>
    {rounds.map((run, i) => {
      const next = task.runs.find(r => r.resumedFrom === run.id)
      const reports = task.reviews.filter(r => r.parentRunId === run.id).toReversed()
      const letters = task.consultations.filter(m => m.runId === run.id || reports.some(r => r.id === m.runId))
      return <div className="round" key={run.id}>
        <div className="line">
          <a href={taskLink(task, run.id)}>第 {rounds.length - i} 轮 · {run.executor} 安排</a>
          {next ? <a className="end" href={taskLink(task, next.id)}>{queued(next) ? '接续排队中' : '已自动继续'}</a>
            : <small className="end">{awaitingChildren(task, run) ? '等待子任务回报' : awaitingTeam(task, run) ? '全部返回后自动继续' : statuses[run.status]}</small>}
        </div>
        {reports.map(r =>
          <div className="round-item" key={r.id}>
            <Avatar id={r.agentId!} size={26} />
            <span><b>{r.executor}</b>{r.presetId && r.presetId !== 'base' && ' · ' + r.presetName} · {r.access === 'develop' && '开发 · '}{r.assignment}
              {r.revision && <a href={taskLink(task, run.id)}> · 版本 {r.revision.slice(0, 12)}</a>}</span>
            <small>{runLabel(task, r)}</small>
          </div>)}
        {letters.map(m =>
          <div className="round-item" key={m.id}>
            <Avatar id={m.agentId} size={26} />
            <span>{m.fromName} 咨询 <b>{m.toName}</b></span>
            <small>{mailStatus[m.status]}</small>
          </div>)}
        <div className="round-next">{awaitingTeam(task, run) ? '下一步' : '原计划'} · {run.nextStep}</div>
      </div>
    })}
  </details>
}

function TeamDialog({ desk, task, refresh, takeback, close }: Props & { takeback: boolean; close: () => void }) {
  const [initial] = useState(task)
  const [owner, select] = useState(takeback ? null : initial.ownerAgentId)
  const [preset, pick] = useState<string>()
  const [busy, saving] = useState(false)
  const [error, fail] = useState('')
  const change = initial.ownerAgentId !== owner
  const running = activeRuns(task).some(r => r.transferId)
  async function save(data: FormData) {
    saving(true)
    try {
      await api(`/tasks/${task.id}/team`, {
        revision: initial.teamChanges.at(-1)?.id ?? 0,
        ownerAgentId: owner, presetId: change && owner ? preset : undefined,
        note: data.get('note') ?? '',
        participantIds: takeback ? initial.participantIds : data.getAll('participant').map(Number),
      })
      await refresh()
      close()
    } catch (e) { fail(String(e)) } finally { saving(false) }
  }
  return <Modal title={takeback ? '接回工作' : '转交与参与'} close={busy ? () => {} : close}>
    <form className="sb-editor" onSubmit={e => { e.preventDefault(); void save(new FormData(e.currentTarget)) }}>
      <fieldset disabled={busy}>
        <h3>{initial.goal}</h3>
        {takeback ? <p>从 {initial.owner} 手中接回，由你决定下一步。保留参与者、讨论和全部执行记录。</p> : <>
          <label>负责人<select aria-label="负责人" value={owner ?? ''} onChange={e => { select(Number(e.target.value) || null); pick(undefined) }}>
            <option value="">我</option>
            {owner && !desk.agents.some(a => a.id === owner) && <option disabled value={owner}>原负责人已删除，请重新选择</option>}
            {desk.agents.map(a => <option key={a.id} value={a.id}>{a.name} · {a.role}</option>)}
          </select></label>
          {change && <PresetPicker agent={desk.agents.find(a => a.id === owner)} value={preset} change={pick}/>}
          <div className="participant-picker">
            <strong>持续参与</strong>
            <small>标记长期跟进这件事的同事。不会自动通知或启动成员。</small>
            {desk.agents.map(a => <label key={a.id}>
              <input type="checkbox" name="participant" value={a.id} defaultChecked={initial.participantIds.includes(a.id)} />
              <Avatar id={a.id} size={32} /><span>{a.name}<small>{a.role}</small></span>
            </label>)}
          </div>
        </>}
        {change && <label>交接说明<textarea rows={2} name="note" placeholder="已知结论、还没解决的问题、下一步…" /></label>}
        {change && running && <p className="notice">将停止原负责人的本轮推进及关联调查、复核、咨询。单独委派的调查不受影响。</p>}
        <small>保存不调用模型，不移交私有会话。{owner && '交接后需另行启动推进。'}</small>
      </fieldset>
      {error && <div role="alert">{error}</div>}
      <footer className="sb-actions">
        <button type="button" disabled={busy} onClick={close}>取消</button>
        <button className="primary" disabled={busy}>{!change ? '保存参与者' : owner ? '确认转交' : '确认接回'}</button>
      </footer>
    </form>
  </Modal>
}
