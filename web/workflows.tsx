import { useEffect, useState } from 'react'
import { ArrowDown, ArrowUp, History, Play, Plus, Trash2, Workflow as FlowIcon } from 'lucide-react'
import type { Desk } from '../src/model.ts'
import type { Instance, Step, Workflow, WorkflowView } from '../src/workflows.ts'
import { api, Modal } from './forms.tsx'
import { Toggle } from './discovery.tsx'
import { ProjectPicker } from './events.tsx'
import { time } from './work.ts'

const labels = { agent: '成员执行', confirm: '人工确认', branch: '条件分支' }
const statuses = { ready: '待推进', running: '执行中', approval: '待确认', question: '待答复', failed: '失败', stopped: '已停止', completed: '已完成' }
function newStep(kind: Step['kind'], id: string = crypto.randomUUID()): Step {
  if (kind === 'branch') return { id, kind, field: '', equals: '', yes: '', no: 'end' }
  return kind === 'confirm' ? { id, kind, text: '' } : { id, kind, text: '', agentId: 0 }
}
function describe(step: Step, desk: Desk) {
  if (step.kind === 'branch') return step.field ? `${step.field} = ${step.equals}` : `上次交付包含「${step.equals}」`
  return (step.kind === 'agent' ? desk.agents.find(a => a.id === step.agentId)?.name ?? '选择成员' : '人工确认') + ' · ' + step.text
}
function Steps({ steps, set, desk }: { steps: Step[]; set: (steps: Step[]) => void; desk: Desk }) {
  function move(index: number, delta: number) {
    const next = [...steps]
    const [item] = next.splice(index, 1)
    next.splice(index + delta, 0, item)
    set(next)
  }
  return <>
    {steps.map((s, index) => {
      const change = (step: Step) => set(steps.map(item => item.id === s.id ? step : item))
      function target(label: string, value: string, update: (v: string) => void) {
        const later = steps.slice(index + 1)
        return <label>{label}<select aria-label={label} value={value} onChange={e => update(e.target.value)}>
          <option value="">下一步</option><option value="end">结束流程</option>
          {later.map((step, n) => <option value={step.id} key={step.id}>第 {index + n + 2} 步 · {describe(step, desk)}</option>)}
          {value && value !== 'end' && !later.some(t => t.id === value) && <option value={value}>请重选后续步骤</option>}
        </select></label>
      }
      return <div className="flow-step" key={s.id}>
        <div className="cap-controls"><strong>第 {index + 1} 步</strong>
          <button type="button" aria-label="上移" disabled={!index} onClick={() => move(index, -1)}><ArrowUp/></button>
          <button type="button" aria-label="下移" disabled={index === steps.length - 1} onClick={() => move(index, 1)}><ArrowDown/></button>
          <button type="button" aria-label="移除步骤" onClick={() => set(steps.filter(item => item.id !== s.id))}><Trash2/></button>
        </div>
        <label>步骤类型<select aria-label="步骤类型" value={s.kind} onChange={e => change(newStep(e.target.value as Step['kind'], s.id))}>
          {Object.entries(labels).map(([key, title]) => <option value={key} key={key}>{title}</option>)}
        </select></label>
        {s.kind === 'branch' ? <>
          <label>输入字段<input value={s.field} placeholder="例如 build.result，留空检查上次交付" onChange={e => change({ ...s, field: e.target.value.trim() })}/></label>
          <label>{s.field ? '字段等于' : '上次交付包含'}<input required={!s.field} value={s.equals} onChange={e => change({ ...s, equals: e.target.value })}/></label>
          <div className="cap-fields">{target('成立时', s.yes, yes => change({ ...s, yes }))}{target('否则', s.no, no => change({ ...s, no }))}</div>
        </> : <>
          {s.kind === 'agent' && <label>执行成员<select aria-label="执行成员" required value={s.agentId || ''} onChange={e => change({ ...s, agentId: Number(e.target.value) })}>
            <option value="">{desk.agents.length ? '选择成员' : '请先在团队中添加成员'}</option>
            {desk.agents.map(a => <option value={a.id} key={a.id}>{a.name} · {a.provider} / {a.model}</option>)}
          </select></label>}
          <label>{s.kind === 'agent' ? '执行要求' : '确认事项'}<textarea aria-label={s.kind === 'agent' ? '执行要求' : '确认事项'} required rows={2} value={s.text} onChange={e => change({ ...s, text: e.target.value })}/></label>
          {target('完成后', s.next ?? '', next => change({ ...s, next }))}
        </>}
      </div>
    })}
    <div className="flow-add">{(['agent', 'confirm', 'branch'] as const).map(kind => <button type="button" key={kind}
      onClick={() => set([...steps, newStep(kind)])}><Plus/>{labels[kind]}</button>)}</div>
  </>
}

type Editor = { kind: 'edit'; item?: Workflow } | { kind: 'start'; item: Workflow; requestId: string }
function EditorForm({ desk, editor, send, close, error, busy, fail }: {
  desk: Desk; editor: Editor; send: (path: string, body: object) => void; close: () => void; error: string; busy: boolean; fail: (message: string) => void
}) {
  const { item } = editor
  const [steps, set] = useState<Step[]>(() => item?.steps ?? [])
  const start = editor.kind === 'start'
  function submit(data: FormData) {
    if (editor.kind === 'start') {
      let input
      try { input = JSON.parse(String(data.get('input') || '{}')) } catch { return fail('请填写有效的 JSON 对象') }
      return send(`/${editor.item.id}/start`, { input, requestId: editor.requestId, revision: editor.item.revision, projectId: Number(data.get('projectId')) || null })
    }
    send(item ? '/' + item.id : '', { name: data.get('name'), goal: data.get('goal'), enabled: data.has('enabled'), steps, revision: item?.revision })
  }
  return <Modal title={start ? '启动工作流' : item ? '编辑工作流' : '新建工作流'} close={close}>
    <form className="sb-editor" onSubmit={e => { e.preventDefault(); submit(new FormData(e.currentTarget)) }}>
      <fieldset disabled={busy}>
        {start ? <>
          <h3>{item!.name} · 版本 {item!.revision}</h3><p>{item!.goal}</p>
          <ol className="flow-order">{steps.map(s => <li key={s.id}>{describe(s, desk)}</li>)}</ol>
          <ProjectPicker projects={desk.projects}/>
          <label>输入数据<textarea aria-label="输入数据" name="input" rows={3} placeholder='例如 {"build":{"result":"error"}}'/></label>
          <small>每次启动创建一项新工作。输入、工作材料和上次交付将发给执行成员，项目工具使用独立副本。</small>
        </> : <>
          <label>工作流名称<input name="name" defaultValue={item?.name} required/></label>
          <label>手动启动的工作目标<input name="goal" defaultValue={item?.goal} required/></label>
          <small>事件启动时使用事件的目标和项目。按顺序执行，可跳到后续步骤或结束。成员接续上次交付和项目版本。</small>
          <Steps steps={steps} set={set} desk={desk}/>
          <label className="cap-check"><input name="enabled" type="checkbox" defaultChecked={item?.enabled ?? true}/>启用工作流</label>
        </>}
        {steps.some(s => s.kind === 'agent') && <small>执行成员步骤会调用模型，可能产生费用。已绑定的事件会自动启动启用中的最新版本。</small>}
      </fieldset>
      {error && <div role="alert">{error}</div>}
      <footer><button type="button" onClick={close} disabled={busy}>取消</button>
        <button className="primary" disabled={busy || !steps.length}>{start ? '确认启动' : '保存工作流'}</button></footer>
    </form>
  </Modal>
}

export function Workflows({ desk, focus }: { desk: Desk; focus?: string }) {
  const [view, show] = useState<WorkflowView>()
  const [editor, edit] = useState<Editor>()
  const [error, fail] = useState('')
  const [busy, saving] = useState(false)
  const [revision, refresh] = useState(0)
  const [selected, select] = useState(Number(focus))
  useEffect(() => { select(Number(focus)) }, [focus])
  useEffect(() => {
    let live = true
    api('/workflows').then(v => { if (live) show(v) }).catch(e => { if (live) fail(String(e)) })
    return () => { live = false }
  }, [desk, revision])
  function open(next?: Editor) { if (!busy) { fail(''); edit(next) } }
  async function send(path: string, body: object) {
    saving(true); fail('')
    try {
      const result = await api('/workflows' + path, body)
      edit(undefined)
      if (result.taskId) select(result.taskId)
      refresh(n => n + 1)
    } catch (e) { fail(String(e)) }
    finally { saving(false) }
  }
  const instances = [...view?.instances ?? []].sort((a, b) => Number(b.taskId === selected) - Number(a.taskId === selected))
  return <div className="cap-runtime automation">
    {!editor && error && <div role="alert">{error}</div>}
    <section className="panel cap-list">
      <header><h2><FlowIcon/>固定工作流</h2><button className="primary" disabled={busy} onClick={() => open({ kind: 'edit' })}><Plus/>新建工作流</button></header>
      <p>手动启动，或在「事件」里绑定。编辑和停用只影响新启动的工作，已有工作按启动时的步骤继续。</p>
      {!view ? <p>正在读取…</p> : !view.definitions.length && <div className="cap-empty"><FlowIcon/><strong>还没有工作流</strong><span>添加成员执行、人工确认或条件分支。</span></div>}
      {view?.definitions.map(item => <div className="cap-item" key={item.id}>
        <div><h3>{item.name}</h3><p>版本 {item.revision} · {item.steps.length} 步 · {item.enabled ? '已启用' : '已停用'}</p>
          <details><summary>查看步骤</summary><ol className="flow-order">{item.steps.map(s => <li key={s.id}>{describe(s, desk)}</li>)}</ol></details></div>
        <div className="cap-controls"><Toggle label={item.name} busy={busy} checked={item.enabled} update={enabled => send('/' + item.id, { ...item, enabled })}/>
          <button disabled={busy} onClick={() => open({ kind: 'edit', item })}>编辑</button>
          <button disabled={busy || !item.enabled} onClick={() => open({ kind: 'start', item, requestId: crypto.randomUUID() })}><Play/>启动</button></div>
      </div>)}
    </section>
    <section className="panel cap-list">
      <h2><History/>运行记录</h2><p>流程完成不等于工作已验收。重试只重做失败的步骤，外部副作用可能重复。</p>
      {view && !instances.length && <p>还没有运行记录</p>}
      {instances.map(item => {
        const { definition, taskId, status, cursor, log } = item
        const current = definition.steps[cursor]
        const act = (action: string) => send('/tasks/' + taskId, { action, revision: item.revision })
        return <article key={taskId} className="flow-instance" data-focus={taskId === selected}>
          <header><h3>{definition.name} · {statuses[status]}</h3><a href={'#desk/' + taskId}>查看工作 #{taskId}</a></header>
          <p>{item.origin} · 版本 {definition.revision} · {time(log[0].at)}</p>
          {current && <strong>第 {cursor + 1} 步 · {describe(current, desk)}</strong>}
          {status === 'failed' && <div role="alert">{log.at(-1)?.message}</div>}
          {status === 'question' && <p>请在工作黑板答复并继续。</p>}
          <details><summary>步骤记录</summary>{log.map((entry, i) => <p key={i}>{time(entry.at)} · 第 {entry.index + 1} 步 · {entry.message}
            {entry.runId && <> <a href={`#desk/${taskId}/${entry.runId}`}>查看执行</a></>}</p>)}</details>
          <div className="cap-controls">
            {status === 'approval' ? <><button disabled={busy} onClick={() => act('reject')}>拒绝并停止</button>
              <button disabled={busy} className="primary" onClick={() => act('approve')}>确认继续</button></> :
              status !== 'completed' && status !== 'stopped' && <button disabled={busy} onClick={() => act('stop')}>停止流程</button>}
            {status === 'failed' && <button className="primary" disabled={busy} onClick={() => act('retry')}>重试此步</button>}
          </div>
        </article>
      })}
    </section>
    {editor && <EditorForm desk={desk} editor={editor} send={send} error={error} busy={busy} fail={fail} close={() => open()}/>}
  </div>
}
