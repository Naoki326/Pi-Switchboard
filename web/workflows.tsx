import { useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Bot, CheckCheck, GitBranch, History, Pencil, Play, Plus, Terminal, Trash2, Workflow as FlowIcon } from 'lucide-react'
import type { Desk } from '../src/model.ts'
import type { Instance, Step, Workflow, WorkflowView } from '../src/workflows.ts'
import { api, Modal } from './forms.tsx'
import { Toggle } from './discovery.tsx'
import { selected } from '../src/choices.ts'
import { PresetPicker } from './selection.tsx'
import { DraftModal, ProjectPicker, useAutomation, useFieldMerge } from './events.tsx'
import { time } from './work.ts'

const types = {
  agent: { name: '成员执行', icon: Bot, hint: '指定成员，交代要完成的工作' },
  program: { name: '本地程序', icon: Terminal, hint: '在项目隔离副本中运行命令并独立核验' },
  confirm: { name: '人工确认', icon: CheckCheck, hint: '等待你确认，再继续推进' },
  branch: { name: '条件分支', icon: GitBranch, hint: '根据输入或上次交付选择下一步' },
}
const kinds = Object.keys(types) as Step['kind'][]
const statuses = { ready: '待推进', running: '执行中', paused: '已暂停', approval: '待确认', question: '待答复', failed: '失败', stopped: '已停止', completed: '已完成' }
function newStep(kind: Step['kind'], id: string = crypto.randomUUID()): Step {
  if (kind === 'program') return { id, kind, agentId: 0, text: '', verify: '', timeoutSeconds: 300, retries: 2 }
  if (kind === 'branch') return { id, kind, field: '', equals: '', yes: '', no: 'end' }
  return kind === 'confirm' ? { id, kind, text: '' } : { id, kind, text: '', agentId: 0 }
}
function describe(step: Step, desk: Desk) {
  if (step.kind === 'branch') return step.field ? `${step.field} = ${step.equals}` : `上次交付包含「${step.equals}」`
  if (step.kind === 'confirm') return '人工确认 · ' + step.text
  const agent = desk.agents.find(a => a.id === step.agentId)
  const member = agent?.name ?? (step.agentId ? '成员已删除' : '选择成员')
  if (step.kind === 'program') return `本地程序 · 经办：${member} · ${step.text}`
  const preset = agent && selected(agent, step.presetId)
  return [member, preset?.name ?? (step.presetId && step.presetId !== 'base' ? '预设已删除' : ''), step.text].filter(Boolean).join(' · ')
}
function StepSummary({ step, desk }: { step: Step; desk: Desk }) {
  if (step.kind !== 'program') return describe(step, desk)
  return <span className="flow-program">{describe(step, desk)}<br/>核验：{step.verify}<br/>
    <small>超时 {step.timeoutSeconds} 秒 · 最多重试 {step.retries} 次</small></span>
}
function StepList({ steps, desk }: { steps: Step[]; desk: Desk }) {
  return <ol className="flow-order">{steps.map(step => <li key={step.id}><StepSummary step={step} desk={desk}/></li>)}</ol>
}
function issue(step: Step, index: number, steps: Step[]) {
  const targets = step.kind === 'branch' ? [step.yes, step.no] : [step.next]
  if (targets.some(id => id && id !== 'end' && steps.findIndex(s => s.id === id) <= index)) return '请重新选择跳转目标，只能跳到后续步骤或结束。'
  if (step.kind === 'program') {
    if (!step.agentId) return '请选择经办成员。'
    if (!step.text.trim()) return '请填写运行命令。'
    if (!step.verify.trim()) return '请填写独立核验命令。'
    if (!Number.isInteger(step.timeoutSeconds) || step.timeoutSeconds < 1 || step.timeoutSeconds > 86400) return '超时秒数须为 1 至 86400 的整数。'
    if (!Number.isInteger(step.retries) || step.retries < 0 || step.retries > 5) return '重试次数须为 0 至 5 的整数。'
    return ''
  }
  if (step.kind === 'agent' && !step.agentId) return '请选择执行成员。'
  if (step.kind === 'branch') return !step.field && !step.equals ? '请填写要匹配的交付内容。' : ''
  return step.text.trim() ? '' : step.kind === 'agent' ? '请填写执行要求。' : '请填写确认事项。'
}

function StepFields({ step, later, index, desk, change }: {
  step: Step; later: Step[]; index: number; desk: Desk; change: (step: Step) => void
}) {
  const memberLabel = step.kind === 'program' ? '经办成员' : '执行成员'
  function target(label: string, value: string, update: (v: string) => void) {
    return <label>{label}<select aria-label={label} value={value} onChange={e => update(e.target.value)}>
      <option value="">{later.length ? '下一步' : '下一步（当前为最后一步）'}</option><option value="end">结束流程</option>
      {later.map((s, n) => <option value={s.id} key={s.id}>第 {index + n + 2} 步 · {describe(s, desk)}</option>)}
      {value && value !== 'end' && !later.some(s => s.id === value) && <option value={value}>请重选后续步骤</option>}
    </select></label>
  }
  return <>
    <label>步骤类型<select aria-label="步骤类型" value={step.kind} onChange={e => change(newStep(e.target.value as Step['kind'], step.id))}>
      {kinds.map(k => <option value={k} key={k}>{types[k].name}</option>)}
    </select></label>
    {step.kind === 'branch' ? <>
      <label>输入字段<input value={step.field} placeholder="例如 build.result，留空检查上次交付" onChange={e => change({ ...step, field: e.target.value.trim() })}/></label>
      <label>{step.field ? '字段等于' : '上次交付包含'}<input value={step.equals} onChange={e => change({ ...step, equals: e.target.value })}/></label>
      <div className="auto-pair">{target('成立时', step.yes, yes => change({ ...step, yes }))}{target('否则', step.no, no => change({ ...step, no }))}</div>
    </> : <>
      {step.kind === 'program' && <small>经办成员只署名，不调用模型。手动启动或绑定事件时需选择已登记项目，命令在隔离副本中执行。</small>}
      {step.kind !== 'confirm' && <label>{memberLabel}<select aria-label={memberLabel} value={step.agentId || ''} onChange={e => {
        const agentId = Number(e.target.value)
        change(step.kind === 'agent' ? { ...step, agentId, presetId: undefined } : { ...step, agentId })
      }}>
        <option value="">{desk.agents.length ? '选择成员' : '请先在团队中添加成员'}</option>
        {!!step.agentId && !desk.agents.some(a => a.id === step.agentId) && <option disabled value={step.agentId}>成员已删除，请重新选择</option>}
        {desk.agents.map(a => <option key={a.id} value={a.id}>{a.name}{step.kind === 'agent' && !a.presets?.length && ' · ' + a.provider + ' / ' + a.model}</option>)}
      </select></label>}
      {step.kind === 'agent' && <PresetPicker agent={desk.agents.find(a => a.id === step.agentId)} value={step.presetId}
        change={presetId => change({ ...step, presetId })}/>}
      {step.kind !== 'confirm' && !desk.agents.length && <small><a href="#agents" target="_blank" rel="noopener">在新标签页添加成员</a>，再回来继续编辑。</small>}
      {step.kind === 'program' ? <>
        <label>运行命令<textarea aria-label="运行命令" aria-required="true" className="flow-program" rows={2} spellCheck={false} autoCapitalize="off" placeholder="例如 npm run build" value={step.text}
          onChange={e => change({ ...step, text: e.target.value })}/></label>
        <label>独立核验命令<textarea aria-label="独立核验命令" aria-required="true" className="flow-program" rows={2} spellCheck={false} autoCapitalize="off" placeholder="必填，例如 test -s dist/index.html" value={step.verify}
          onChange={e => change({ ...step, verify: e.target.value })}/></label>
        <div className="auto-pair">
          <label>超时（秒）<input type="number" min={1} max={86400} value={Number.isNaN(step.timeoutSeconds) ? '' : step.timeoutSeconds}
            onChange={e => change({ ...step, timeoutSeconds: e.target.valueAsNumber })}/></label>
          <label>重试次数<input type="number" min={0} max={5} value={Number.isNaN(step.retries) ? '' : step.retries}
            onChange={e => change({ ...step, retries: e.target.valueAsNumber })}/></label>
        </div>
        <small>超时 1 至 86400 秒，失败后可重试 0 至 5 次。每次重试都从同一输入重建副本。<br/>
          <code>SWITCHBOARD_INPUT</code> 是启动输入（JSON），<code>SWITCHBOARD_ATTEMPT</code> 是尝试次数，从 1 开始。</small>
      </> : <label>{step.kind === 'agent' ? '执行要求' : '确认事项'}<textarea rows={3} value={step.text}
        placeholder={step.kind === 'agent' ? '说明需要交付的结果，成员会接续上次交付和项目版本' : '例如：是否已核对变更，可以交给下一位成员？'}
        onChange={e => change({ ...step, text: e.target.value })}/></label>}
      {target('完成后', step.next ?? '', next => change({ ...step, next }))}
    </>}
  </>
}

type Editor = { kind: 'edit'; item?: Workflow; first?: Step['kind'] } | { kind: 'start'; item: Workflow; requestId: string }
function EditorForm({ desk, editor, send, close, error, busy, fail: clearError, recover }: {
  recover: (apply: (latest: Workflow) => void) => void
  desk: Desk; editor: Editor; send: (path: string, body: object) => void; close: () => void; error: string; busy: boolean; fail: (message: string) => void
}) {
  const { item } = editor
  const [validation, validate] = useState('')
  function fail(message: string) { clearError(''); validate(message) }
  const [draft, set] = useState<Step[]>(() => item?.steps ?? (editor.kind === 'edit' && editor.first ? [newStep(editor.first)] : []))
  const steps = editor.kind === 'start' ? editor.item.steps : draft
  const [selected, select] = useState(steps[0]?.id)
  const index = steps.findIndex(s => s.id === selected)
  const step = steps[index]
  const start = editor.kind === 'start'
  const hasProgram = steps.some(s => s.kind === 'program')
  const hasAgent = steps.some(s => s.kind === 'agent')
  const active = useRef<HTMLButtonElement>(null)
  useEffect(() => { active.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }, [index, selected])
  function update(next: Step[], focus: number) {
    set(next)
    select(next[focus]?.id)
    fail('')
  }
  function move(delta: number) {
    const next = [...steps]
    next.splice(index, 1)
    next.splice(index + delta, 0, step)
    update(next, index + delta)
  }
  const { form, common, merge, review } = useFieldMerge()
  function rebase(latest: Workflow) {
    if (!item || start) return
    common(item, latest)
    merge('流程步骤', item.steps, steps, latest.steps, next => {
      set(next)
      select(id => next.some(s => s.id === id) ? id : next[0]?.id)
    })
  }
  function submit(data: FormData) {
    if (review || busy) return
    validate('')
    if (editor.kind === 'start') {
      const projectId = Number(data.get('projectId')) || null
      if (hasProgram && !projectId) return fail('本地程序需要关联已登记项目。')
      let input
      try { input = JSON.parse(String(data.get('input') || '{}')) } catch { return fail('请填写有效的 JSON 对象') }
      if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('输入数据须为 JSON 对象，例如 {"status":"ok"}。')
      return send(`/${editor.item.id}/start`, { input, requestId: editor.requestId, revision: editor.item.revision, projectId })
    }
    for (const [i, s] of steps.entries()) {
      const message = issue(s, i, steps)
      if (message) { select(s.id); return fail(`第 ${i + 1} 步：${message}`) }
    }
    send(item ? '/' + item.id : '', { name: data.get('name'), goal: data.get('goal'), enabled: data.has('enabled'), steps, revision: item?.revision })
  }
  const Dialog = start ? Modal : DraftModal
  return <Dialog title={start ? '启动工作流' : item ? '编辑工作流' : '新建工作流'} close={close} busy={busy}>
    <form ref={form} className={'sb-editor auto-editor' + (start ? '' : ' builder')} onSubmit={e => { e.preventDefault(); submit(new FormData(e.currentTarget)) }}>
      <fieldset disabled={busy}>
        {start ? <>
          <h3>{item!.name} · 版本 {item!.revision}</h3><p>{item!.goal}</p>
          <StepList steps={steps} desk={desk}/>
          {hasProgram ? <label>关联项目（必选）<select name="projectId" aria-label="关联项目" aria-required="true" defaultValue="" onChange={() => fail('')}>
            <option value="" disabled>{desk.projects.length ? '选择已登记项目' : '请先登记项目'}</option>
            {desk.projects.map(p => <option key={p.id} value={p.id}>{p.name} · {p.path}</option>)}
          </select></label> : <ProjectPicker projects={desk.projects}/>}
          <label>输入数据<textarea aria-label="输入数据" name="input" rows={3} spellCheck={false} autoCapitalize="off" onChange={() => fail('')} placeholder='JSON 对象，例如 {"build":{"result":"error"}}'/></label>
          <small>每次启动创建一项新工作。输入留空时使用空对象 {'{}'}。{hasAgent && '输入、工作材料和上次交付将发给执行成员，项目工具使用独立副本。'}</small>
          {hasProgram && <small>本地程序在项目隔离副本中运行，不调用模型。<code>SWITCHBOARD_INPUT</code> 传入 JSON，<code>SWITCHBOARD_ATTEMPT</code> 从 1 开始。重试时从同一输入重建副本。</small>}
        </> : <>
          <div className="auto-pair">
            <label>工作流名称<input name="name" data-initial-focus defaultValue={item?.name} required placeholder="例如：构建核查"/></label>
            <label>手动启动的工作目标<input name="goal" defaultValue={item?.goal} required placeholder="事件启动时改用事件的目标和项目"/></label>
          </div>
          <div className="flow-layout">
            <div className="flow-outline">
              <h3>流程步骤 <small>{steps.length} 步</small></h3>
              <div className="flow-steps">{steps.map((s, i) => {
                const { icon: Icon, name } = types[s.kind]
                const title = describe(s, desk)
                return <button type="button" key={s.id} title={title} ref={s === step ? active : null} aria-pressed={step === s}
                  aria-label={`第 ${i + 1} 步 ${name}`} onClick={() => select(s.id)}>
                  <span className="auto-icon" data-kind={s.kind}><Icon/></span>
                  <span className="flex"><b>{i + 1}. {name}</b><small className="cut">{issue(s, i, steps) || title}</small></span>
                </button>
              })}</div>
              <div className="flow-add">{kinds.map(kind => {
                const { icon: Icon, name } = types[kind]
                return <button type="button" key={kind} onClick={() => update([...steps, newStep(kind)], steps.length)}><Icon/>{name}<Plus/></button>
              })}</div>
            </div>
            <section className="flow-fields">
              {step ? <>
                <div className="line"><h3 className="flex">第 {index + 1} 步</h3>
                  <button type="button" aria-label="上移" title="上移" disabled={!index} onClick={() => move(-1)}><ArrowUp/></button>
                  <button type="button" aria-label="下移" title="下移" disabled={index === steps.length - 1} onClick={() => move(1)}><ArrowDown/></button>
                  <button type="button" className="quiet danger" aria-label="移除步骤" title="移除步骤" onClick={() => update(steps.filter(s => s !== step), Math.min(index, steps.length - 2))}><Trash2/></button>
                </div>
                <StepFields step={step} later={steps.slice(index + 1)} index={index} desk={desk} change={next => update(steps.map(s => s === step ? next : s), index)}/>
              </> : <div className="cap-empty"><FlowIcon/><strong>添加第一个步骤</strong><span>选择成员执行、本地程序、人工确认或条件分支</span></div>}
            </section>
          </div>
        </>}
      </fieldset>
      <footer>
        {validation && <div role="alert">{validation}</div>}
        {error && <div role="alert">{error}{item && <button type="button" disabled={busy} onClick={() => recover(rebase)}>刷新最新配置并保留草稿</button>}</div>}
        {review}
        {(hasAgent || hasProgram) && <small>{hasAgent && '成员执行会调用模型，可能产生费用。'}{hasAgent && hasProgram && '混排时，成员中断或网络异常会核对记录后尝试接续。'}已绑定的事件会自动启动启用中的最新版本。</small>}
        {!start && <label className="cap-check"><input name="enabled" disabled={busy} type="checkbox" defaultChecked={item?.enabled ?? true}/>启用工作流</label>}
        <button type="button" className="end" onClick={close} disabled={busy}>{!start && (error || review) ? '放弃草稿' : '取消'}</button>
        <button className="primary" disabled={busy || !!review || !steps.length || (start && hasProgram && !desk.projects.length)}>{start ? '确认启动' : '保存工作流'}</button>
      </footer>
    </form>
  </Dialog>
}

function needsAction(item: Instance) { return ['approval', 'question', 'failed', 'paused'].includes(item.status) }

export function Workflows({ desk, focus }: { desk: Desk; focus?: string }) {
  const { view, feedback, loading, refresh, recover, busy, saving, error, fail, notify } = useAutomation<WorkflowView>('/workflows', desk)
  const [editor, edit] = useState<Editor>()
  const [selected, select] = useState(Number(focus))
  const [pendingOnly, filter] = useState(false)
  const focused = useRef<HTMLElement>(null)
  const lastFocus = useRef(focus)
  useEffect(() => {
    if (focus && focus !== lastFocus.current) { select(Number(focus)); filter(false) }
    lastFocus.current = focus
  }, [focus])
  function open(next?: Editor) { if (!busy) { fail(''); edit(next) } }
  async function send(path: string, body: object, message = editor?.kind === 'start' ? '已启动工作流' : '已保存工作流') {
    saving(true); fail(''); notify('')
    try {
      const result = await api('/workflows' + path, body)
      edit(undefined)
      if (editor?.kind === 'start' && result.taskId) { select(result.taskId); filter(false) }
      notify(message)
      refresh()
    } catch (e) { fail(`${editor?.kind === 'start' ? '启动' : editor ? '保存' : '操作'}未成功：${e instanceof Error ? e.message : e}`) }
    finally { saving(false) }
  }
  const locked = busy || !!editor
  const instances = [...view?.instances ?? []].sort((a, b) => Number(b.taskId === selected) - Number(a.taskId === selected))
  const canceled = new Set(desk.tasks.filter(t => t.canceledAt).map(t => t.id))
  const pending = instances.filter(item => !canceled.has(item.taskId) && needsAction(item))
  const matched = instances.find(i => i.taskId === selected)?.taskId
  useEffect(() => {
    const card = focused.current
    if (!matched || !card) return
    if (matched === Number(focus)) {
      card.querySelector('details')!.open = true
      card.querySelector('h3')?.focus({ preventScroll: true })
    }
    card.scrollIntoView({ block: 'start' })
  }, [matched, focus])
  return <div className="automation">
    <header className="auto-head"><div><h2>工作流</h2><p>手动启动，或绑定事件自动执行。</p></div>
      <button className="primary" disabled={locked} onClick={() => open({ kind: 'edit' })}><Plus/>新建工作流</button></header>
    {feedback}
    {!editor && error && <div role="alert">{error}<button onClick={() => { fail(''); refresh() }}>重新读取</button></div>}
    {loading && <p>正在读取…</p>}
    {!view ? null : !view.definitions.length ? <section className="auto-empty">
      <h3>还没有工作流</h3><p>选择第一步，开始编排。</p>
      <div className="auto-choices">{kinds.map(kind => {
        const { name, icon: Icon, hint } = types[kind]
        return <button key={kind} disabled={locked} aria-label={'从' + name + '开始'} onClick={() => open({ kind: 'edit', first: kind })}>
          <span className="auto-icon" data-kind={kind}><Icon/></span><Plus/><strong>{name}</strong><span>{hint}</span>
        </button>
      })}</div>
    </section> : <section className="panel cap-list auto-list">
      {view.definitions.map(item => <div className="cap-item" data-config={String(item.id)} key={item.id}>
        <span className="auto-icon"><FlowIcon/></span>
        <div className="flex"><h3>{item.name}</h3><p>版本 {item.revision} · {item.steps.length} 步 · {item.enabled ? '已启用' : '已停用'}</p>
          <details><summary>查看步骤</summary><StepList steps={item.steps} desk={desk}/></details></div>
        <div className="cap-controls"><Toggle label={item.name} busy={locked} checked={item.enabled} update={enabled => send('/' + item.id, { ...item, enabled }, `已${enabled ? '启用' : '停用'} ${item.name}`)}/>
          <button disabled={locked} onClick={() => open({ kind: 'edit', item })}><Pencil/>编辑</button>
          <button className="launch" disabled={locked || !item.enabled} onClick={() => open({ kind: 'start', item, requestId: crypto.randomUUID() })}><Play/>启动</button></div>
      </div>)}
      <p>编辑和停用只影响新启动的工作。</p>
    </section>}
    <section className="auto-history">
      <header><h2><History/>运行记录</h2>
        {!!instances.length && <div className="auto-filter"><button aria-pressed={!pendingOnly} onClick={() => filter(false)}>全部 {instances.length}</button>
          <button aria-pressed={pendingOnly} onClick={() => filter(true)}>待处理 {pending.length}</button></div>}
      </header>
      {view && !instances.length && <p>还没有运行记录</p>}
      {pendingOnly && !pending.length && <p>当前没有需要处理的步骤</p>}
      {(pendingOnly ? pending : instances).map(item => {
        const { definition, taskId, status, cursor, log } = item
        const current = definition.steps[cursor]
        const retryAt = status === 'ready' && !canceled.has(taskId) && item.retryAt
        const act = (action: string) => send('/tasks/' + taskId, { action, revision: item.revision }, `已更新工作 #${taskId} 的流程状态`)
        return <article key={taskId} ref={taskId === selected ? focused : null} className="panel flow-instance" data-focus={taskId === selected}>
          <header><h3 tabIndex={-1}>{definition.name}<span className="auto-state" data-status={status}> · {retryAt ? '等待重试' : statuses[status]}</span></h3><a href={'#desk/' + taskId}>查看工作 #{taskId}</a></header>
          <p>{item.origin} · 版本 {definition.revision} · {time(log[0].at)}</p>
          {current && <div className="flow-now"><b>第 {cursor + 1} / {definition.steps.length} 步</b><StepSummary step={current} desk={desk}/>
            {current.kind === 'program' && !!item.attempt && <p>第 {item.attempt} 次尝试</p>}
            {retryAt && <p>下次自动重试：<time dateTime={retryAt}>{time(retryAt)}</time></p>}
          </div>}
          {canceled.has(taskId) ? <p>工作已取消。要继续处理，请先在工作详情中重新开启。</p> : <>
            {status === 'failed' && <><div role="alert">{log.at(-1)?.message}</div><p>重试只重做此步，可能重复外部操作。</p></>}
            {status === 'paused' && <p>流程已暂停。继续时，未完成的步骤可能重复外部操作。</p>}
            {status === 'question' && <a href={'#desk/' + taskId}>到工作黑板答复</a>}
            {status === 'completed' && <p>流程已结束，工作验收请到工作页办理。</p>}
            <div className="cap-controls">
              {status === 'approval' ? <><button disabled={locked} onClick={() => act('reject')}>拒绝并停止</button>
                <button disabled={locked} className="primary" onClick={() => act('approve')}>确认继续</button></> :
                status !== 'completed' && status !== 'stopped' && <button disabled={locked} onClick={() => act('stop')}>停止流程</button>}
              {status === 'paused' && <button className="primary" disabled={locked} onClick={() => act('resume')}>继续流程</button>}
              {status === 'failed' && <button className="primary" disabled={locked} onClick={() => act('retry')}>重试此步</button>}
            </div>
          </>}
          <details><summary>步骤记录</summary>{log.map((entry, i) => <p key={i}>{time(entry.at)} · 第 {entry.index + 1} 步 · {entry.message}
            {entry.runId && <> <a href={`#desk/${taskId}/${entry.runId}`}>查看执行</a></>}</p>)}</details>
        </article>
      })}
    </section>
    {editor && <EditorForm desk={desk} editor={editor} send={send} error={error} busy={busy} fail={fail} close={() => open()}
      recover={apply => recover(latest => {
        const current = latest.definitions.find(w => w.id === editor.item?.id)
        if (!current || !editor.item) throw Error('找不到工作流')
        apply(current)
        edit({ ...editor, item: current })
      })}/>}
  </div>
}
