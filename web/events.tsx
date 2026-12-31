import { Activity, useEffect, useRef, useState, type ReactNode } from 'react'
import { Clock, History, Pencil, Plus, Webhook } from 'lucide-react'
import type { EventView, Source, SourceConfig } from '../src/events.ts'
import type { Desk, Project } from '../src/model.ts'
import { api, Modal } from './forms.tsx'
import { Toggle } from './discovery.tsx'
import { time } from './work.ts'
import './automation.css'

function localDate(iso: string) {
  const date = new Date(iso)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace(/:00$/, '')
}

export function ProjectPicker({ projects, selected }: { projects: Project[]; selected?: number | null }) {
  return <label>关联项目<select aria-label="关联项目" name="projectId" defaultValue={selected ?? ''}>
    <option value="">独立工作</option>
    {projects.map(p => <option key={p.id} value={p.id}>{p.name} · {p.path}</option>)}
  </select></label>
}

const intervals = [[86400, '天'], [3600, '小时'], [60, '分钟'], [1, '秒']] as const
function unit(seconds: number) { return intervals.find(([n]) => seconds % n === 0)! }
function frequency(seconds: number | null) {
  if (!seconds) return '仅一次'
  const [size, name] = unit(seconds)
  return '每 ' + seconds / size + ' ' + name
}

export function useAutomation<T>(path: string, desk: Desk) {
  const [view, show] = useState<T>()
  const [readError, setReadError] = useState('')
  const [revision, reload] = useState(0)
  const [busy, saving] = useState(false)
  const [error, fail] = useState('')
  const [success, notify] = useState('')
  useEffect(() => {
    let live = true
    api(path).then(v => {
      if (live) { show(v); setReadError('') }
    }).catch(e => { if (live) setReadError(e.message) })
    return () => { live = false }
  }, [desk, path, revision])
  useEffect(() => {
    if (!success) return
    const timer = setTimeout(() => notify(''), 3000)
    return () => clearTimeout(timer)
  }, [success])
  function refresh() { setReadError(''); reload(n => n + 1) }
  async function recover(apply: (latest: T) => void) {
    saving(true)
    try {
      apply(await api(path))
      fail(''); refresh()
    } catch (e) { fail(`刷新未成功：${e}`) }
    finally { saving(false) }
  }
  const feedback = <>
    {success && <div className="auto-success" role="status">✓ {success}</div>}
    {readError && <div role="alert">读取未成功：{readError}<button onClick={refresh}>重新读取</button></div>}
  </>
  return { view, feedback, loading: !view && !readError, refresh, recover, busy, saving, error, fail, notify }
}

export function DraftModal({ title, close, busy, children }: { title: string; close: () => void; busy: boolean; children: ReactNode }) {
  const [hidden, hide] = useState(false)
  function dismiss() { if (!busy) hide(true) }
  return <>
    {hidden && <div className="auto-head"><button autoFocus className="primary" onClick={() => hide(false)}>继续编辑</button>
      <button onClick={close}>放弃草稿</button></div>}
    <Activity mode={hidden ? 'hidden' : 'visible'}><Modal title={title} close={dismiss}>{children}</Modal></Activity>
  </>
}

type Conflict = { label: string; latest: string; adopt: () => void }

export function useFieldMerge() {
  const form = useRef<HTMLFormElement>(null)
  const [conflicts, setConflicts] = useState<Conflict[]>([])
  function merge<T>(label: string, base: T, draft: T, latest: T, apply: (value: T) => void) {
    const remote = JSON.stringify(latest)
    if (remote === JSON.stringify(base) || remote === JSON.stringify(draft)) return
    if (JSON.stringify(base) === JSON.stringify(draft)) apply(latest)
    else setConflicts(list => [...list, { label, latest: typeof latest === 'string' ? latest : remote, adopt: () => apply(latest) }])
  }
  function input(name: string) { return form.current!.elements.namedItem(name) as HTMLInputElement }
  function text(name: string, label: string, base: string, latest: string) {
    const field = input(name)
    merge(label, base, field.value, latest, value => { field.value = value })
  }
  function common(base: { name: string; goal: string; enabled: boolean }, latest: typeof base) {
    text('name', '名称', base.name, latest.name)
    text('goal', '工作目标', base.goal, latest.goal)
    const enabled = input('enabled')
    merge('启用状态', base.enabled, enabled.checked, latest.enabled, value => { enabled.checked = value })
  }
  const conflict = conflicts[0]
  function resolve() { setConflicts(list => list.slice(1)) }
  const review = conflict && <div role="alert" style={{ overflowWrap: 'anywhere', maxHeight: '25vh', overflow: 'auto' }}>
    <mark>{conflict.label}有冲突</mark> 最新值：{conflict.latest || '（空）'}
    <button type="button" onClick={() => { conflict.adopt(); resolve() }}>采用最新值</button>
    <button type="button" onClick={resolve}>保留草稿值</button>
  </div>
  return { form, input, merge, text, common, review }
}

function EventEditor({ item, initial, desk, save, close, error, busy, workflows, recover }: {
  recover: (apply: (latest: Source) => void) => void
  initial?: Source['trigger']['kind']; workflows: EventView['workflows']; item?: Source; desk: Desk; save: (config: SourceConfig) => void; close: () => void; error: string; busy: boolean
}) {
  const [workflowId, select] = useState(item?.workflowId ?? null)
  const trigger = item?.trigger
  const [kind, choose] = useState(trigger?.kind ?? initial ?? 'webhook')
  const timer = trigger?.kind === 'timer' ? trigger : undefined
  const webhook = trigger?.kind === 'webhook' ? trigger : undefined
  const size = timer?.every ? unit(timer.every)[0] : 3600
  const { form, input, merge, text, common, review } = useFieldMerge()
  function rebase(latest: Source) {
    if (!item) return
    common(item, latest)
    text('projectId', '关联项目', String(item.projectId ?? ''), String(latest.projectId ?? ''))
    merge('创建工作后', item.workflowId ?? null, workflowId, latest.workflowId ?? null, select)
    const next = latest.trigger
    if (webhook && next.kind === 'webhook') {
      text('field', '匹配字段', webhook.field, next.field)
      text('equals', '等于', webhook.equals, next.equals)
    }
    if (timer && next.kind === 'timer') {
      text('start', '开始时间', localDate(timer.start), localDate(next.start))
      const every = input('every'), units = input('unit')
      merge('重复间隔（秒）', timer.every, Number(every.value) * Number(units.value) || null, next.every, seconds => {
        const size = seconds ? unit(seconds)[0] : 3600
        units.value = String(size)
        every.value = seconds ? String(seconds / size) : ''
      })
    }
  }
  function submit(form: FormData) {
    if (review || busy) return
    const value = (k: string) => String(form.get(k) ?? '')
    save({ workflowId, name: value('name').trim(), enabled: form.has('enabled'), goal: value('goal').trim(), projectId: Number(value('projectId')) || null,
      trigger: kind === 'webhook' ? { kind, field: value('field').trim(), equals: value('equals') } :
        { kind, start: timer && value('start') === localDate(timer.start) ? timer.start : new Date(value('start')).toISOString(), every: Number(value('every')) * Number(value('unit')) || null } })
  }
  return <DraftModal title={item ? '编辑事件' : '添加事件'} close={close} busy={busy}>
    <form ref={form} className="sb-editor auto-editor event-editor" onSubmit={e => { e.preventDefault(); submit(new FormData(e.currentTarget)) }}>
      <fieldset disabled={busy}>
        <label>事件名称<input name="name" data-initial-focus defaultValue={item?.name} required placeholder={kind === 'timer' ? '例如：每日巡检' : '例如：构建失败'}/></label>
        <div className="event-layout">
          <section>
            <h3>何时触发</h3>
            <div className="event-kind" role="group" aria-label="事件来源">
              <button type="button" disabled={!!item} aria-pressed={kind === 'webhook'} onClick={() => choose('webhook')}><Webhook/>Webhook</button>
              <button type="button" disabled={!!item} aria-pressed={kind === 'timer'} onClick={() => choose('timer')}><Clock/>定时任务</button>
            </div>
            <div className="auto-pair" hidden={kind !== 'webhook'}>
              <label>匹配字段<input name="field" placeholder="build.status" defaultValue={webhook?.field}/></label>
              <label>等于<input name="equals" placeholder="failed" defaultValue={webhook?.equals}/></label>
            </div>
            {kind === 'webhook' && <small>按 JSON 字段精确匹配。字段留空接收所有已认证的投递。匹配的内容会写入工作背景，请勿发送凭据。</small>}
            <div className="timer-fields" hidden={kind !== 'timer'}>
              <label>开始时间<input type="datetime-local" step="1" disabled={kind !== 'timer'} required name="start" defaultValue={timer && localDate(timer.start)}/></label>
              <div className="auto-pair">
                <label>重复间隔<input type="number" min="1" name="every" disabled={kind !== 'timer'} placeholder="留空仅一次" defaultValue={timer?.every ? timer.every / size : ''}/></label>
                <label>单位<select name="unit" defaultValue={size}>{intervals.map(([n, label]) => <option value={n} key={n}>{label}</option>)}</select></label>
              </div>
              <small>按本机时区填写。服务恢复时只补最近一次，停用期间不补发周期任务。</small>
            </div>
          </section>
          <section>
            <h3>创建工作</h3>
            <ProjectPicker projects={desk.projects} selected={item?.projectId}/>
            <label>工作目标<textarea aria-label="工作目标" required name="goal" rows={2} placeholder="触发后要完成什么？" defaultValue={item?.goal}/></label>
            <label>创建工作后<select aria-label="创建工作后" value={workflowId ?? ''} onChange={e => select(Number(e.target.value) || null)}>
              <option value="">仅创建工作</option>
              {workflows.map(w => <option key={w.id} value={w.id}>启动 · {w.name}{w.enabled ? '' : '（已停用）'}</option>)}
            </select></label>
            {workflowId && <small>自动启动最新版本，输入会发给执行成员，可能产生模型费用。工作流停用时只创建工作。</small>}
          </section>
        </div>
      </fieldset>
      <footer>
        {error && <div role="alert">{error}{item && <button type="button" disabled={busy} onClick={() => recover(rebase)}>刷新最新配置并保留草稿</button>}</div>}
        {review}
        <label className="cap-check"><input type="checkbox" name="enabled" disabled={busy} defaultChecked={item?.enabled ?? true}/>启用事件</label>
        <button className="end" type="button" onClick={close} disabled={busy}>{error || review ? '放弃草稿' : '取消'}</button><button className="primary" disabled={busy || !!review}>保存事件</button>
      </footer>
    </form>
  </DraftModal>
}

function Endpoint({ id }: { id: number }) {
  const address = new URL('./api/hooks/' + id, location.href).href
  return <>
    <p>POST <code>{address}</code></p>
    <p>通过门户投递时沿用该入口的登录和同源要求。同机程序可在服务启动时显示的本机地址后加 <code>/api/hooks/{id}</code>。</p>
    <p>发送 JSON 对象，请求头 X-Switchboard-Key 填接收密钥。重试时沿用同一 Idempotency-Key，避免重复创建工作。</p>
  </>
}

const outcomes = { created: '已创建', filtered: '未匹配', disabled: '已停用', paused: '已建工作，工作流已停用' }
export function Events({ desk }: { desk: Desk }) {
  const { view, feedback, loading, refresh, recover, busy, saving, error, fail, notify } = useAutomation<EventView>('/events', desk)
  const [editor, edit] = useState<{ item?: Source; initial?: Source['trigger']['kind'] }>()
  const [secret, reveal] = useState<{ id: number; key: string }>()
  async function save(config: Partial<SourceConfig>, item?: Source, rotate = false) {
    saving(true); fail(''); notify('')
    try {
      const result = await api('/events' + (item ? '/' + item.id : '') + (rotate ? '/rotate' : ''), { ...config, revision: item?.revision })
      edit(undefined)
      if (result.key) reveal(result)
      notify(rotate ? '已重置接收密钥' : editor ? `已保存事件 ${config.name}` : `已${config.enabled ? '启用' : '停用'} ${config.name}`)
      refresh()
    } catch (e) { fail(`${rotate ? '重置' : '保存'}未成功：${e instanceof Error ? e.message : e}`) }
    finally { saving(false) }
  }
  const [source, setSource] = useState(0)
  const history = view?.history.filter(h => !source || h.sourceId === source)
  function add(initial: Source['trigger']['kind']) { fail(''); edit({ initial }) }
  return <div className="automation">
    <header className="auto-head"><div><h2>事件接入</h2><p>接收外部投递，或按计划创建工作。</p></div>
      <button className="primary" disabled={busy || !view || !!editor} onClick={() => add('webhook')}><Plus/>添加事件</button></header>
    {feedback}
    {!editor && error && <div role="alert">{error}<button onClick={() => { fail(''); refresh() }}>重新读取</button></div>}
    {loading && <p>正在读取…</p>}
    {!view ? null : !view.sources.length ? <section className="auto-empty">
      <h3>还没有事件源</h3><p>选择触发方式。默认只创建工作，不调用模型。</p>
      <div className="auto-choices">
        <button disabled={!!editor} onClick={() => add('webhook')}><span className="auto-icon"><Webhook/></span><Plus/><strong>Webhook</strong><span>接收外部系统发送的 JSON，按字段筛选</span></button>
        <button disabled={!!editor} onClick={() => add('timer')}><span className="auto-icon" data-kind="confirm"><Clock/></span><Plus/><strong>定时任务</strong><span>在指定时间执行一次，或按固定间隔重复</span></button>
      </div>
    </section> : <section className="panel cap-list auto-list">
      {view.sources.map(item => <div className="cap-item" data-config={String(item.id)} key={item.id}>
        <span className="auto-icon" data-kind={item.trigger.kind === 'timer' ? 'confirm' : 'agent'}>{item.trigger.kind === 'timer' ? <Clock/> : <Webhook/>}</span>
        <div className="flex"><h3>{item.name}</h3>
          <p>{item.trigger.kind === 'timer' ? `定时任务 · ${frequency(item.trigger.every)}${item.nextAt ? ' · 下次 ' + time(item.nextAt) : ''}` :
            `Webhook · ${item.trigger.field ? item.trigger.field + ' = ' + item.trigger.equals : '所有投递'}`} · {item.enabled ? '已启用' : '已停用'}</p>
          <p>{desk.projects.find(p => p.id === item.projectId)?.name ?? '独立工作'} · {item.goal}</p>
          {item.workflowId && <a href="#capabilities/workflows">工作流 · {view.workflows.find(w => w.id === item.workflowId)?.name}</a>}
          {item.trigger.kind === 'webhook' && <details><summary>接入方式</summary><Endpoint id={item.id}/>
            <button disabled={busy || !!editor} onClick={() => { if (confirm('重置后旧密钥立即失效。确认重置？')) void save({}, item, true) }}>重置密钥</button>
          </details>}
        </div>
        <div className="cap-controls"><Toggle label={item.name} checked={item.enabled} busy={busy || !!editor} update={enabled => save({ ...item, enabled }, item)}/>
          <button disabled={busy || !!editor} onClick={() => { fail(''); edit({ item }) }}><Pencil/>编辑</button></div>
      </div>)}
    </section>}
    <section className="auto-history">
      <header><h2><History/>触发记录</h2>
        {!!view?.sources.length && <select aria-label="按事件源筛选" value={source} onChange={e => setSource(Number(e.target.value))}>
          <option value={0}>全部事件源</option>{view.sources.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>}
      </header>
      {history && !history.length && <p>还没有触发记录</p>}
      {!!history?.length && <div className="panel auto-list">
      {history.map(h => <div className="cap-item" key={h.id}><div><strong>{h.name}<span className="auto-state" data-status={h.status}> · {outcomes[h.status]}</span></strong>
        <p>{time(h.receivedAt)}{h.delivery && ' · ' + h.delivery}</p></div>
        {h.taskId && <a href={'#desk/' + h.taskId}>查看工作 #{h.taskId}</a>}
      </div>)}</div>}
    </section>
    {editor && view && <EventEditor desk={desk} initial={editor.initial} workflows={view.workflows} item={editor.item} close={() => { if (!busy) { edit(undefined); fail('') } }}
      recover={apply => recover(latest => {
        const current = latest.sources.find(s => s.id === editor.item?.id)
        if (!current || !editor.item) throw Error('找不到事件源')
        apply(current)
        edit({ item: current })
      })}
      save={config => save(config, editor.item)} busy={busy} error={error}/>}
    {secret && <Modal title="保存接收密钥" close={() => reveal(undefined)}><div className="cap-results">
      <Endpoint id={secret.id}/><label>接收密钥<input readOnly value={secret.key} onFocus={e => e.target.select()}/></label>
      <p>密钥仅显示这一次。遗失时请在接入方式中重置。</p><button className="primary" onClick={() => reveal(undefined)}>已保存密钥</button>
    </div></Modal>}
  </div>
}
