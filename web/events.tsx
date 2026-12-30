import { useEffect, useState } from 'react'
import { Clock, Plus, Radio, Webhook } from 'lucide-react'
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

function EventEditor({ item, desk, save, close, error, busy, workflows }: {
  workflows: EventView['workflows']; item?: Source; desk: Desk; save: (config: SourceConfig) => void; close: () => void; error: string; busy: boolean
}) {
  const [workflowId, select] = useState(item?.workflowId ?? null)
  const trigger = item?.trigger
  const [kind, choose] = useState(trigger?.kind ?? 'webhook')
  const timer = trigger?.kind === 'timer' ? trigger : undefined
  const webhook = trigger?.kind === 'webhook' ? trigger : undefined
  function submit(form: FormData) {
    const value = (k: string) => String(form.get(k) ?? '')
    save({ workflowId, name: value('name').trim(), enabled: form.has('enabled'), goal: value('goal').trim(), projectId: Number(value('projectId')) || null,
      trigger: kind === 'webhook' ? { kind, field: value('field').trim(), equals: value('equals') } :
        { kind, start: new Date(value('start')).toISOString(), every: Number(value('every')) || null } })
  }
  return <Modal title={item ? '编辑事件' : '添加事件'} close={close}>
    <form className="sb-editor" onSubmit={e => { e.preventDefault(); submit(new FormData(e.currentTarget)) }}>
      <fieldset disabled={busy}>
        <label>事件名称<input name="name" defaultValue={item?.name} required placeholder="例如：构建失败"/></label>
        <label>事件来源<select aria-label="事件来源" disabled={!!item} value={kind} onChange={e => choose(e.target.value as Source['trigger']['kind'])}>
          <option value="webhook">Webhook</option><option value="timer">定时任务</option>
        </select></label>
        {kind === 'webhook' ? <>
          <div className="cap-fields">
            <label>匹配字段<input name="field" placeholder="build.status" defaultValue={webhook?.field}/></label>
            <label>等于<input name="equals" placeholder="failed" defaultValue={webhook?.equals}/></label>
          </div>
          <small>按点号分隔的 JSON 路径精确匹配。字段留空时接收所有已认证的投递。匹配的内容会写入工作背景，请勿发送凭据。</small>
        </> : <>
          <label>开始时间<input type="datetime-local" step="1" required name="start" defaultValue={timer && localDate(timer.start)}/></label>
          <label>重复间隔（秒）<input type="number" min="1" name="every" placeholder="留空仅执行一次" defaultValue={timer?.every ?? ''}/></label>
          <small>按当前设备时区填写。服务恢复后只补最近一次，停用期间不补发周期任务。</small>
        </>}
        <ProjectPicker projects={desk.projects} selected={item?.projectId}/>
        <label>工作目标<textarea aria-label="工作目标" required name="goal" rows={2} defaultValue={item?.goal}/></label>
        <label>创建工作后<select aria-label="创建工作后" value={workflowId ?? ''} onChange={e => select(Number(e.target.value) || null)}>
          <option value="">仅创建工作</option>
          {workflows.map(w => <option key={w.id} value={w.id}>启动 · {w.name}{w.enabled ? '' : '（已停用）'}</option>)}
        </select></label>
        {workflowId && <small>此事件将自动启动启用的最新版本。输入会发给执行成员，可能产生模型费用。工作流停用时只创建工作。</small>}
        <label className="cap-check"><input type="checkbox" name="enabled" defaultChecked={item?.enabled ?? true}/>启用事件</label>
      </fieldset>
      {error && <div role="alert">{error}</div>}
      <footer><button type="button" onClick={close} disabled={busy}>取消</button><button className="primary" disabled={busy}>保存事件</button></footer>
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
  const [editor, edit] = useState<{ item?: Source }>()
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
  return <div className="cap-runtime automation">
    {!editor && error && <div role="alert">{error}</div>}
    <section className="panel cap-list">
      <header><h2><Radio/>事件接入</h2><button className="primary" disabled={busy} onClick={() => { fail(''); edit({}) }}><Plus/>添加事件</button></header>
      <p>匹配后创建工作。只有绑定工作流才会自动推进。关闭页面不影响接收和计时。</p>
      {!view ? <p>正在读取…</p> : !view.sources.length && <div className="cap-empty"><Webhook/><strong>还没有事件源</strong><span>接收外部系统的 Webhook，或定时创建工作。</span></div>}
      {view?.sources.map(item => <div className="cap-item" key={item.id}>
        <div><h3>{item.name}</h3>
          <p>{item.trigger.kind === 'timer' ? `定时任务 · ${item.trigger.every ? `每 ${item.trigger.every} 秒` : '仅一次'}${item.nextAt ? ' · 下次 ' + time(item.nextAt) : ''}` :
            `Webhook · ${item.trigger.field ? item.trigger.field + ' = ' + item.trigger.equals : '所有投递'}`} · {item.enabled ? '已启用' : '已停用'}</p>
          <p>{desk.projects.find(p => p.id === item.projectId)?.name ?? '独立工作'} · {item.goal}</p>
          {item.workflowId && <a href="#capabilities/workflows">工作流 · {view.workflows.find(w => w.id === item.workflowId)?.name}</a>}
          {item.trigger.kind === 'webhook' && <details><summary>接入方式</summary><Endpoint id={item.id}/>
            <button disabled={busy} onClick={() => { if (confirm('重置后旧密钥立即失效。确认重置？')) void save({}, item, true) }}>重置密钥</button>
          </details>}
        </div>
        <div className="cap-controls"><Toggle label={item.name} checked={item.enabled} busy={busy} update={enabled => save({ ...item, enabled }, item)}/>
          <button disabled={busy} onClick={() => { fail(''); edit({ item }) }}>编辑</button></div>
      </div>)}
    </section>
    <section className="panel cap-list">
      <h2><Clock/>触发记录</h2><p>按接收时间倒序。未匹配的投递不创建工作。</p>
      {view && !view.history.length && <p>还没有触发记录</p>}
      {view?.history.map(h => <div className="cap-item" key={h.id}><div><strong>{h.name} · {outcomes[h.status]}</strong>
        <p>{time(h.receivedAt)}{h.delivery && ' · ' + h.delivery}</p></div>
        {h.taskId && <a href={'#desk/' + h.taskId}>查看工作 #{h.taskId}</a>}
      </div>)}
    </section>
    {editor && view && <EventEditor desk={desk} workflows={view.workflows} item={editor.item} close={() => { if (!busy) { edit(undefined); fail('') } }}
      save={config => save(config, editor.item)} busy={busy} error={error}/>}
    {secret && <Modal title="保存接收密钥" close={() => reveal(undefined)}><div className="cap-results">
      <Endpoint id={secret.id}/><label>接收密钥<input readOnly value={secret.key} onFocus={e => e.target.select()}/></label>
      <p>密钥仅显示这一次。遗失时请在接入方式中重置。</p><button className="primary" onClick={() => reveal(undefined)}>已保存密钥</button>
    </div></Modal>}
  </div>
}
