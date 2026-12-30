import { useEffect, useState } from 'react'
import { Clock, History, Pencil, Plus, Webhook } from 'lucide-react'
import type { EventView, Source, SourceConfig } from '../src/events.ts'
import type { Desk, Project } from '../src/model.ts'
import { api, Modal } from './forms.tsx'
import { Toggle } from './discovery.tsx'
import { time } from './work.ts'
import './automation.css'

function localDate(iso: string) {
  const date = new Date(iso)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19)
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

function EventEditor({ item, initial, desk, save, close, error, busy, workflows }: {
  initial?: Source['trigger']['kind']; workflows: EventView['workflows']; item?: Source; desk: Desk; save: (config: SourceConfig) => void; close: () => void; error: string; busy: boolean
}) {
  const [workflowId, select] = useState(item?.workflowId ?? null)
  const trigger = item?.trigger
  const [kind, choose] = useState(trigger?.kind ?? initial ?? 'webhook')
  const timer = trigger?.kind === 'timer' ? trigger : undefined
  const webhook = trigger?.kind === 'webhook' ? trigger : undefined
  const size = timer?.every ? unit(timer.every)[0] : 3600
  function submit(form: FormData) {
    const value = (k: string) => String(form.get(k) ?? '')
    save({ workflowId, name: value('name').trim(), enabled: form.has('enabled'), goal: value('goal').trim(), projectId: Number(value('projectId')) || null,
      trigger: kind === 'webhook' ? { kind, field: value('field').trim(), equals: value('equals') } :
        { kind, start: new Date(value('start')).toISOString(), every: Number(value('every')) * Number(value('unit')) || null } })
  }
  return <Modal title={item ? '编辑事件' : '添加事件'} close={close}>
    <form className="sb-editor auto-editor event-editor" onSubmit={e => { e.preventDefault(); submit(new FormData(e.currentTarget)) }}>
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
        {error && <div role="alert">{error}</div>}
        <label className="cap-check"><input type="checkbox" name="enabled" defaultChecked={item?.enabled ?? true}/>启用事件</label>
        <button className="end" type="button" onClick={close} disabled={busy}>取消</button><button className="primary" disabled={busy}>保存事件</button>
      </footer>
    </form>
  </Modal>
}

function Endpoint({ id }: { id: number }) {
  const address = new URL('./api/hooks/' + id, location.href).href
  return <>
    <p>POST <code>{address}</code></p>
    {location.protocol === 'https:' && <p>统一入口需登录态和同源 Origin。同机程序可直接投递到 <code>http://127.0.0.1:4317/api/hooks/{id}</code></p>}
    <p>发送 JSON 对象，请求头 X-Switchboard-Key 填接收密钥。重试时沿用同一 Idempotency-Key，避免重复创建工作。</p>
  </>
}

const outcomes = { created: '已创建', filtered: '未匹配', disabled: '已停用', paused: '已建工作，工作流已停用' }
export function Events({ desk }: { desk: Desk }) {
  const [view, show] = useState<EventView>()
  const [editor, edit] = useState<{ item?: Source; initial?: Source['trigger']['kind'] }>()
  const [secret, reveal] = useState<{ id: number; key: string }>()
  const [busy, saving] = useState(false)
  const [error, fail] = useState('')
  const [revision, reload] = useState(0)
  useEffect(() => {
    let live = true
    api('/events').then(v => { if (live) show(v) }).catch(e => { if (live) fail(String(e)) })
    return () => { live = false }
  }, [desk, revision])
  async function save(config: object, item?: Source, rotate = false) {
    saving(true); fail('')
    try {
      const result = await api('/events' + (item ? '/' + item.id : '') + (rotate ? '/rotate' : ''), { ...config, revision: item?.revision })
      edit(undefined)
      if (result.key) reveal(result)
      reload(v => v + 1)
    } catch (e) { fail(String(e)) }
    finally { saving(false) }
  }
  const [source, setSource] = useState(0)
  const history = view?.history.filter(h => !source || h.sourceId === source)
  function add(initial: Source['trigger']['kind']) { fail(''); edit({ initial }) }
  return <div className="automation">
    <header className="auto-head"><div><h2>事件接入</h2><p>接收外部投递，或按计划创建工作。</p></div>
      <button className="primary" disabled={busy} onClick={() => add('webhook')}><Plus/>添加事件</button></header>
    {!editor && error && <div role="alert">{error}</div>}
    {!view ? <p>正在读取…</p> : !view.sources.length ? <section className="auto-empty">
      <h3>还没有事件源</h3><p>选择触发方式。默认只创建工作，不调用模型。</p>
      <div className="auto-choices">
        <button onClick={() => add('webhook')}><span className="auto-icon"><Webhook/></span><Plus/><strong>Webhook</strong><span>接收外部系统发送的 JSON，按字段筛选</span></button>
        <button onClick={() => add('timer')}><span className="auto-icon" data-kind="confirm"><Clock/></span><Plus/><strong>定时任务</strong><span>在指定时间执行一次，或按固定间隔重复</span></button>
      </div>
    </section> : <section className="panel cap-list auto-list">
      {view.sources.map(item => <div className="cap-item" key={item.id}>
        <span className="auto-icon" data-kind={item.trigger.kind === 'timer' ? 'confirm' : 'agent'}>{item.trigger.kind === 'timer' ? <Clock/> : <Webhook/>}</span>
        <div className="flex"><h3>{item.name}</h3>
          <p>{item.trigger.kind === 'timer' ? `定时任务 · ${frequency(item.trigger.every)}${item.nextAt ? ' · 下次 ' + time(item.nextAt) : ''}` :
            `Webhook · ${item.trigger.field ? item.trigger.field + ' = ' + item.trigger.equals : '所有投递'}`} · {item.enabled ? '已启用' : '已停用'}</p>
          <p>{desk.projects.find(p => p.id === item.projectId)?.name ?? '独立工作'} · {item.goal}</p>
          {item.workflowId && <a href="#capabilities/workflows">工作流 · {view.workflows.find(w => w.id === item.workflowId)?.name}</a>}
          {item.trigger.kind === 'webhook' && <details><summary>接入方式</summary><Endpoint id={item.id}/>
            <button disabled={busy} onClick={() => { if (confirm('重置后旧密钥立即失效。确认重置？')) void save({}, item, true) }}>重置密钥</button>
          </details>}
        </div>
        <div className="cap-controls"><Toggle label={item.name} checked={item.enabled} busy={busy} update={enabled => save({ ...item, enabled }, item)}/>
          <button disabled={busy} onClick={() => { fail(''); edit({ item }) }}><Pencil/>编辑</button></div>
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
      save={config => save(config, editor.item)} busy={busy} error={error}/>}
    {secret && <Modal title="保存接收密钥" close={() => reveal(undefined)}><div className="cap-results">
      <Endpoint id={secret.id}/><label>接收密钥<input readOnly value={secret.key} onFocus={e => e.target.select()}/></label>
      <p>密钥仅显示这一次。遗失时请在接入方式中重置。</p><button className="primary" onClick={() => reveal(undefined)}>已保存密钥</button>
    </div></Modal>}
  </div>
}
