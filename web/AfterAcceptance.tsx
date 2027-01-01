import { useRef, useState } from 'react'
import type { Desk, Task } from '../src/model.ts'
import { selected } from '../src/choices.ts'
import { Checks } from './RequirementChecks.tsx'
import { api, Modal } from './forms.tsx'
import { attempt, taskLink, time, transferFor } from './work.ts'

const titles = { note: '补充意见', reopen: '重新打开', continue: '继续推进' }
export type AfterAction = keyof typeof titles

export function AcceptanceHistory({ task }: { task: Task }) {
  if (!task.acceptances?.length) return null
  return <details className="acceptance-history">
    <summary>验收记录 · {task.acceptances.length}</summary>
    {task.acceptances.toReversed().map(record => <div key={record.id}>
      <div className="line">
        {record.runId ? <a href={taskLink(task, record.runId)}>
          {attempt(task, record.runId)}成果{record.revision && ` · ${record.revision.slice(0, 12)}`}
        </a> : '旧记录未指定成果'}
        <span>{record.actor ?? '验收人未记载'} · 验收{record.conclusion}</span>
        <time dateTime={record.acceptedAt}>{time(record.acceptedAt)}</time>
      </div>
      {record.checks && <Checks title="验收时核对" checks={record.checks} />}
    </div>)}
  </details>
}

export function AfterAcceptance({ desk, task, action, close, saved }: {
  desk: Desk; task: Task; action: AfterAction; close: () => void; saved: () => void
}) {
  // Pin the user's target while desk polling continues in the background.
  const [target] = useState(() => ({ record: task.acceptances.at(-1)!, transfer: transferFor(task), projectId: task.projectId }))
  const [text, write] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const request = useRef('')
  const note = action === 'note'
  const advance = action === 'continue'
  const { record, transfer, projectId } = target
  const agent = desk.agents.find(a => a.id === transfer?.agentId)
  const preset = agent && selected(agent, transfer?.presetId)
  const changed = !task.acceptedAt || record.id !== task.acceptances?.at(-1)?.id ||
    (advance && (task.projectId !== projectId || transfer?.id !== transferFor(task)?.id))
  const blocked = changed ? '工作状态已变化，请返回核对。'
    : advance && !agent ? '当前由你负责或原负责人已不可用。请先重新打开，再安排执行者。'
    : advance && !record.runId ? '旧验收记录未指定交付，请先重新打开，再安排执行。'
    : advance && transfer?.presetId && transfer.presetId !== 'base' && !preset ? '负责人的预设已不可用，请重新打开后安排执行。' : ''
  const disabled = !!blocked || (action !== 'reopen' && !text.trim())
  async function submit() {
    if (disabled || busy) return
    setBusy(true)
    fail('')
    request.current ||= crypto.randomUUID()
    try {
      await api(`/tasks/${task.id}/after-accept`, {
        action, acceptanceId: record.id, requestId: request.current, text,
        ...advance ? { projectId, transferId: transfer?.id } : {},
      })
      saved()
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    } finally { setBusy(false) }
  }
  return <Modal title={titles[action]} close={busy ? () => {} : close}>
    <form className="action" onSubmit={e => { e.preventDefault(); void submit() }}>
      <h3>{task.goal}</h3>
      <div className="notice">{record.runId ? `${attempt(task, record.runId)}成果 · ` : ''}已验收于 {time(record.acceptedAt)}
        {record.revision && <p>代码版本 <code>{record.revision}</code></p>}
      </div>
      {note ? <p>在黑板上公开讨论，不启动执行，工作仍为已验收。</p> : <>
        <p>{task.archivedAt && '同时移出归档。'}保留负责人、讨论和历次验收记录。继续时从原选定版本开始。</p>
        {!advance && <p>恢复为进行中，不会自动启动执行。</p>}
        {advance && agent && <small>将新要求记入黑板，交给{agent.name}按原交付继续执行一次，不自动分工。
          {projectId ? `可在「${desk.projects.find(p => p.id === projectId)?.name}」的独立副本修改和测试，不会自动上线。` : '独立工作，不访问项目目录。'}
          工作材料{projectId && '和代码'}将发送给 {preset?.name && `${preset.name} · `}{preset?.model?.model ?? agent.model}。{desk.lab ? '模拟模型，不计费。' : '调用模型可能产生费用。'}
        </small>}
      </>}
      {action !== 'reopen' && <label>{note ? '补充意见' : '新要求'}
        <textarea data-initial-focus rows={4} required value={text} disabled={busy || !!blocked}
          onChange={e => { write(e.target.value); request.current = ''; fail('') }}/>
      </label>}
      {(blocked || error) && <div role="alert">{blocked || error}</div>}
      <footer className="line">
        <button type="button" disabled={busy} onClick={close}>取消</button>
        <button className="primary" disabled={disabled || busy}>{note ? '发布意见' : advance ? '确认继续推进' : '确认重新打开'}</button>
      </footer>
    </form>
  </Modal>
}
