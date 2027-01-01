import { Activity, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { BookOpen, Check, Cpu, FileText, Plug, Plus, Trash2, Users } from 'lucide-react'
import type { Capabilities, PiSettings, Skill, Service } from '../src/capabilities.ts'
import { NetworkPanel, type NetworkDraft } from './network.tsx'
import { StoragePanel } from './StoragePanel.tsx'
import { MethodCatalog, useMethods } from './Methods.tsx'
import { Workflows } from './workflows.tsx'
import { Events } from './events.tsx'
import type { Desk, Model } from '../src/model.ts'
import { api, Modal } from './forms.tsx'
import { Builtins, Discover, Extensions, LocalSkills, Toggle } from './discovery.tsx'
import { CapabilityHeader, CategoryNav, Matches, category, type Destination, type Section } from './CapabilityIndex.tsx'
import { ProfileEditor } from './profiles.tsx'
import './capabilities.css'

type RuntimeDraft = { base?: PiSettings; patch: Partial<PiSettings> }
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const labels = { defaultModel:'新成员默认模型', thinking:'思考强度', instructions:'通用指令', retry:'失败后自动重试', compaction:'自动压缩上下文' }
type Editor = { section: 'skills' | 'mcp'; item?: Skill | Service; remove?: boolean }
const thinking = { auto: 'Pi 默认', off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高' }
const modelId = ({ provider, model }: Model) => JSON.stringify({ provider, model })

type Feedback = { area: Section | 'network'; kind: 'saved' | 'error'; text: string }
type Props = { desk: Desk; tab?: string; focus?: string; origin?: string; refresh: () => Promise<void> }

export function CapabilitiesPage({ desk, tab, focus, origin, refresh }: Props) {
  const [data, setData] = useState<Capabilities>()
  const [models, list] = useState<Model[]>()
  const [modelError, setModelError] = useState('')
  const [modelAttempt, retry] = useState(0)
  const section = category(tab)
  const { methods } = useMethods(section === 'skills')
  const [query, search] = useState('')
  const [target, aim] = useState<Destination>()
  const [editor, edit] = useState<Editor>()
  const [collapsed, collapse] = useState(false)
  const [review, warn] = useState('')
  const [member, select] = useState<{ id: number; presetId?: string }>()
  const trigger = useRef<HTMLElement | null>(null)
  const [feedback, report] = useState<Feedback>()
  const [error, fail] = useState('')
  const [busy, saving] = useState(false)
  const draftKey = 'sb-draft:runtime:' + location.pathname
  const [runtime, setRuntime] = useState<RuntimeDraft>(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(draftKey) ?? 'null')
      if (saved?.base && saved.patch) return saved
    } catch { return { patch:{} } }
    return { patch:{} }
  })
  const { patch } = runtime
  function change(next: Partial<PiSettings>) {
    setRuntime(Object.keys(next).length ? {base:runtime.base ?? data?.settings, patch:next} : {patch:{}})
  }
  useEffect(() => {
    try {
      if (Object.keys(patch).length) sessionStorage.setItem(draftKey, JSON.stringify(runtime))
      else sessionStorage.removeItem(draftKey)
    } catch { return }
  }, [runtime,draftKey])
  const [network, configure] = useState<NetworkDraft>({})
  const content = useRef<HTMLDivElement>(null)
  const searching = !!query.trim()
  const profile = desk.agents.find(a => a.id === member?.id)
  useEffect(() => {
    let live = true
    setModelError('')
    api('/models').then(v => { if (live) list(v) }).catch(e => { if (live) setModelError(String(e)) })
    return () => { live = false }
  }, [modelAttempt])
  async function load(discard = false) {
    fail('')
    saving(true)
    try {
      const fresh: Capabilities = await api('/capabilities')
      if (data && discard) {
        if (feedback?.area === 'network') configure({})
        else if (feedback?.area === 'settings') change({})
        else edit(undefined)
      }
      warn(!discard && (editor?.item || feedback?.area === 'network') ?
        '配置已更新，已保留本地修改。请核对后再保存。' : '')
      setData(fresh)
      report(undefined)
    }
    catch (e) { fail(String(e)) }
    finally { saving(false) }
  }
  useEffect(() => {
    if (!data || (!busy && !editor && !Object.keys(patch).length && !Object.keys(network).length)) void load()
  }, [])
  useLayoutEffect(() => {
    if (feedback?.kind === 'error' || error) {
      const notice = [...document.querySelectorAll<HTMLElement>('.capabilities [role=alert]')].find(n => n.checkVisibility())
      notice?.scrollIntoView({ block: 'center' })
    }
  }, [feedback, error])
  useEffect(() => {
    if (feedback?.kind !== 'saved') return
    const timer = setTimeout(() => report(undefined), 3000)
    return () => clearTimeout(timer)
  }, [feedback])
  useLayoutEffect(() => {
    const container = content.current
    if (!container || !target || target.section !== section || searching) return
    function locate() {
      const node = target?.target ? [...container!.querySelectorAll<HTMLElement>('[data-config="' + CSS.escape(target.target) + '"]')]
        .find(n => n.checkVisibility()) : container
      if (!node) return false
      if (node instanceof HTMLDetailsElement) node.open = true
      node.tabIndex = -1
      node.focus({preventScroll:true})
      node.scrollIntoView({block:'nearest'})
      if (target?.target && !matchMedia('(prefers-reduced-motion: reduce)').matches) node.animate([{outline:'2px solid var(--amber)'},{outline:'2px solid transparent'}],1500)
      aim(undefined)
      return true
    }
    if (locate()) return
    const observer = new MutationObserver(() => { if (locate()) observer.disconnect() })
    observer.observe(container, {childList:true,subtree:true,attributes:true,attributeFilter:['hidden','style']})
    const timer = setTimeout(() => aim(undefined), 4000)
    return () => { observer.disconnect(); clearTimeout(timer) }
  }, [section, target, searching])
  async function save(update: object, text: string) {
    saving(true)
    const area = 'section' in update && typeof update.section === 'string'
      ? update.section === 'network' ? 'network' : category(update.section) : section
    report(undefined)
    fail('')
    try {
      setData(await api('/capabilities', { ...update, revision: data!.revision }))
      if (area === 'settings') change({})
      if (area === 'network') configure({})
      if (area === editor?.section && !collapsed && !searching) edit(undefined)
      warn('')
      report({ area, kind:'saved', text })
    } catch (e) { report({ area, kind:'error', text: e instanceof Error ? e.message : String(e) }) }
    finally { saving(false) }
  }
  useLayoutEffect(() => {
    if (!editor && trigger.current) {
      trigger.current.focus({preventScroll:true})
      trigger.current = null
    }
  }, [editor])
  function open(next?: Editor) {
    if (next && document.activeElement instanceof HTMLElement) trigger.current = document.activeElement
    collapse(false)
    warn('')
    edit(next)
    fail('')
    report(undefined)
  }
  function go(to: Destination) {
    if (to.presetId) select({id: Number(to.target), presetId: to.presetId})
    else if (searching) aim(to)
    search('')
    location.hash = 'capabilities/' + to.section
  }
  function notice(area: Feedback['area']) {
    if (feedback?.area !== area) return null
    return feedback.kind === 'saved' ? <div className="cap-saved" role="status"><Check/>{feedback.text}</div> :
      <div role="alert">保存未成功：{feedback.text}
        <div className="line"><button className="primary" type="button" disabled={busy} onClick={() => load()}>刷新最新配置并保留草稿</button>
          {(editor || area === 'settings' || area === 'network') && <button type="button" disabled={busy} onClick={() => load(true)}>放弃本地修改</button>}</div></div>
  }
  if (!data) return error ? <div role="alert">{error} <button onClick={() => load()}>重新加载能力配置</button></div> :
    <p role="status">正在加载能力配置…</p>
  const editing = editor?.section === section && !collapsed
  const latest = editor?.item && (editor.section === 'skills' ? data.skills : data.services).find(x => x.name === editor.item!.name)
  const warning = review && <div className="cap-warning" role="status">{review}</div>
  const skills = section === 'skills'
  const items = skills ? data.skills : data.services
  const title = skills ? '单文件技能' : 'MCP 服务'
  const dirty = Object.keys(patch).length > 0
  const overlap = (Object.keys(labels) as (keyof PiSettings)[]).find(k =>
    k in patch && runtime.base && !same(runtime.base[k],data.settings[k]) && !same(patch[k],data.settings[k]))
  function resolve(key: keyof PiSettings, keep: boolean) {
    const next = {...patch}
    if (!keep) delete next[key]
    setRuntime({ base:{ ...runtime.base!, [key]:data!.settings[key] }, patch:next })
  }
  const reviewField = overlap && <div className="cap-warning" role="alert">
    {labels[overlap]}有冲突。最新值：{JSON.stringify(data.settings[overlap])}
    <button type="button" onClick={() => resolve(overlap,false)}>采用最新值</button>
    <button type="button" onClick={() => resolve(overlap,true)}>保留草稿值</button>
  </div>
  const proxyDirty = (network.mode ?? data.network.mode) !== data.network.mode ||
    (data.network.mode === 'custom' && (!!network.address || network.bypass !== undefined && network.bypass !== data.network.noProxy))
  return <section className="capabilities" data-searching={searching}>
    <CapabilityHeader query={query} search={search} origin={origin}/>
    <CategoryNav section={section} data={data} go={go} dirty={dirty || proxyDirty}/>
    <div className="cap-content">
    {searching && <>{feedback && notice(feedback.area)}
      <Matches data={data} query={query.trim()} desk={desk} go={go} busy={busy} save={save}/></>}
    <div ref={content} hidden={searching}>
    {!editing && error && <div role="alert">{error}</div>}
    {!editing && warning}
    {!editing && section !== 'settings' && notice(section)}
    {collapsed && editor && <div className="line cap-warning">有未保存的{editor.section === 'skills' ? '技能' : ' MCP 服务'}草稿
      <button onClick={() => { go(editor); collapse(false) }}>继续编辑</button>
      <button onClick={() => open()}>放弃草稿</button></div>}
    <div hidden={section !== 'settings'}>
      <Runtime models={models} error={modelError} retry={() => retry(n => n+1)} settings={data.settings} busy={busy}
        patch={patch} change={p => { change(p); report(undefined) }} feedback={reviewField || notice('settings')} conflict={!!overlap || feedback?.area === 'settings' && feedback.kind === 'error'}
        save={settings => save({ section: 'settings', settings }, '运行设置已保存')} />
      <NetworkPanel network={data.network} revision={data.revision} changes={network} feedback={notice('network')}
        models={models} preferred={data.settings.defaultModel} busy={busy}
        update={v => { configure(v); report(undefined) }} save={network => save({ section: 'network', network }, '网络代理已保存')} />
    </div>
    <Activity mode={section === 'storage' ? 'visible' : 'hidden'}><StoragePanel/></Activity>
    <Activity mode={section === 'workflows' ? 'visible' : 'hidden'}><Workflows desk={desk} focus={focus}/></Activity>
    <Activity mode={section === 'events' ? 'visible' : 'hidden'}><Events desk={desk}/></Activity>
    {section === 'presets' && <section className="panel cap-list">
      <h2><Users/>工作预设</h2>
      <p>选择成员，调整成员基础或为不同工作保存预设。</p>
      {!desk.agents.length && <div className="cap-empty">还没有成员<a href="#agents/manage">前往成员管理</a></div>}
      {desk.agents.map(a => <div className="cap-item" key={a.id} data-config={a.id}>
        <div><h3>{a.name}</h3><p>{a.presets?.length ?? 0} 套预设 · 默认：{a.presets?.find(p => p.id === a.defaultPresetId)?.name ?? '成员基础'}</p></div>
        <button onClick={() => select({id:a.id})}>能力与预设</button>
      </div>)}
      {profile && <ProfileEditor agent={profile} initialPresetId={member?.presetId} refresh={refresh} close={() => select(undefined)}
        onSaved={() => report({area:'presets',kind:'saved',text:'工作预设已保存'})}/>}
    </section>}
    {section === 'tools' && <Builtins data={data} busy={busy} save={save}/>}
    {section === 'extensions' && <Extensions data={data} busy={busy} save={save}/>}
    {skills && <MethodCatalog methods={methods}/>}
    {(section === 'skills' || section === 'mcp') && <section className="panel cap-list">
      <header><h2>{title} <small>{items.filter(item => item.enabled).length} / {items.length} 已启用</small></h2>
        <button className="primary" disabled={busy || !!editor} onClick={() => open({ section })}><Plus/>{skills ? '添加技能' : '添加 MCP 服务'}</button>
      </header>
      <p>{skills ? '这里只导入 SKILL.md 正文，不含相邻手册和脚本。' :
        '内置服务无需填写连接。「连接并发现」仅列出工具，不调用。'}</p>
      {!items.length && <div className="cap-empty">{skills ? <BookOpen/> : <Plug/>}<strong>{skills ? '还没有单文件技能' : '还没有 MCP 服务'}</strong>
        <span>{skills ? '把常用的工作方法整理成技能，供团队复用。' : '可接入 HTTP 或本地 stdio 服务。'}</span></div>}
      {items.map(item => <div className="cap-item" key={item.name} data-config={item.name}>
        <div><h3>{item.name}</h3><p>{'description' in item ? item.description : item.transport === 'builtin' ?
          '工作台内置 · 管理成员、能力、工作和自动化。' :
          `${item.transport === 'http' ? 'HTTP' : '本地 stdio'} · ${item.readOnly.length ? '只读工具：' + item.readOnly.join('、') : '未指定只读工具'}`}</p>
          {'markdown' in item && <>
            <small>{item.source} · {item.version}</small>
            {methods?.some(m => m.name === item.name) ? <div className="cap-warning">已有同名专业方法，不加载此正文。</div> :
              item.source === '本机 Pi' && <div className="cap-warning">仅有扫描正文，不能作为单文件技能加载。</div>}
          </>}</div>
        <div className="cap-controls">
          <Toggle label={item.name} checked={item.enabled} busy={busy} update={enabled =>
            save({ section, name: item.name, action: 'edit', enabled }, `${item.name} 已${enabled ? '启用' : '停用'}`)} />
          {!skills && item.enabled && <Discover key={data.revision} name={item.name} section="mcp" revision={data.revision}/>}
          {(!('transport' in item) || item.transport !== 'builtin') && <>
            <button disabled={busy || !!editor} onClick={() => open({ section, item })}>编辑</button>
            <button className="quiet danger" aria-label={'移除 ' + item.name} disabled={busy || !!editor} onClick={() => open({ section, item, remove: true })}><Trash2/></button>
          </>}
        </div>
      </div>)}
    </section>}
    </div>
    <Activity mode={editing ? 'visible' : 'hidden'}>
      {editor && <CapabilityEditor editor={editor} latest={latest} busy={busy} close={() => open()} dismiss={() => collapse(true)}
        save={save} error={<>{warning}{error && <div role="alert">{error}</div>}{notice(editor.section)}</>} fail={fail}/>}
    </Activity>
    </div>
  </section>
}

function Runtime({ settings, save, patch, change, busy, models, error, retry, feedback, conflict }: {
  conflict: boolean
  models?: Model[]; error: string; settings: PiSettings; save: (v: PiSettings) => void; busy: boolean
  patch: Partial<PiSettings>; change: (v: Partial<PiSettings>) => void; retry: () => void; feedback: ReactNode
}) {
  const draft = { ...settings, ...patch }
  function update(value: Partial<PiSettings>) {
    const next = { ...patch, ...value }
    for (const key of Object.keys(next) as (keyof PiSettings)[]) {
      if (JSON.stringify(next[key]) === JSON.stringify(settings[key])) delete next[key]
    }
    change(next)
  }
  const current = draft.defaultModel ? modelId(draft.defaultModel) : ''
  const dirty = Object.keys(patch).length > 0
  return <form className="cap-runtime" onSubmit={e => { e.preventDefault(); if (!conflict && dirty && !busy) save(draft) }}>
    <section className="panel">
      <h2><Cpu/>模型与执行</h2><p>设置由所有成员共用，从新会话开始生效。</p>
      <div className="cap-fields">
        <label data-config="model">新成员默认模型<select aria-label="新成员默认模型" disabled={!models || busy} value={current}
          onChange={e => update({ defaultModel: e.target.value ? JSON.parse(e.target.value) : null })}>
          <option value="">创建成员时选择</option>
          {current && !models?.some(m => modelId(m) === current) && <option value={current}>{draft.defaultModel!.model}（未找到）</option>}
          {models?.map(m => <option value={modelId(m)} key={modelId(m)}>{m.provider} / {m.model}</option>)}
        </select><small>{error || (models ? `Pi 提供 ${models.length} 个模型，不更改已有成员。` : '正在读取 Pi 模型…')}</small></label>
        <label data-config="thinking">思考强度<select aria-label="思考强度" value={draft.thinking} disabled={busy}
          onChange={e => update({ thinking: e.target.value as PiSettings['thinking'] })}>
          {Object.entries(thinking).map(([value, label]) => <option key={value} value={value}>{label}{value !== 'auto' && ` · ${value}`}</option>)}
        </select><small>Pi 会按模型支持的档位调整。</small></label>
      </div>
      {error && <button type="button" onClick={retry}>重新读取模型</button>}
      {([['compaction', '自动压缩上下文', '会话接近上下文上限时，用模型总结较早的内容。'],
        ['retry', '失败后自动重试', '遇到可恢复的模型错误时由 Pi 重试，可能产生额外费用。']] as const).map(([key, name, description]) =>
        <div className="cap-item" key={key} data-config={key}><div><strong>{name}</strong><p>{description}</p></div>
          <Toggle label={name} busy={busy} checked={draft[key]} update={v => update({ [key]: v })}/>
        </div>)}
    </section>
    <section className="panel" data-config="instructions">
      <h2><FileText/>通用指令</h2>
      <p>追加到所有成员的新工作和对话中，不替代各自的职责。请勿填写密钥。</p>
      <textarea aria-label="通用指令" rows={3} disabled={busy} value={draft.instructions} onChange={e => update({ instructions: e.target.value })}
        placeholder="例如：用简体中文回复；修改代码后，说明运行了哪些测试。"/>
    </section>
    {conflict ? <div className="cap-conflict">{feedback}</div> : <>
    {feedback}
    <footer data-dirty={dirty}><span>{dirty ? '有未保存的运行设置更改' : '仅用于此工作台，不修改个人 Pi 配置。'}</span>
      {dirty && <button type="button" disabled={busy} onClick={() => change({})}>放弃更改</button>}
      <button type="submit" disabled={!dirty || busy} className="primary">{busy ? '保存中…' : '保存设置'}</button></footer></>}
  </form>
}

function CapabilityEditor({ editor, latest, busy, close, dismiss, save, error, fail }: {
  latest?: Skill | Service; dismiss: () => void
  editor: Editor; busy: boolean; close: () => void; save: (data: object, status: string) => void; error: ReactNode; fail: (message: string) => void
}) {
  const { item, section, remove } = editor
  const skills = section === 'skills'
  const title = skills ? '技能' : ' MCP 服务'
  const [text, setMarkdown] = useState<string>()
  const [origin, from] = useState<Skill['source']>()
  const [active, enable] = useState<boolean>()
  const [tools, setTools] = useState<string>()
  const [invalid, mark] = useState('')
  const [dirty, touch] = useState(false)
  const current = latest ?? item
  const savedText = current && 'markdown' in current ? current.markdown : ''
  const markdown = text ?? savedText
  const [accepted, accept] = useState<Skill | Service>()
  const previous = accepted ?? item
  const overlap = !remove && previous && current && (
    'markdown' in previous && text !== undefined && text !== savedText && previous.markdown !== savedText ||
    'readOnly' in previous && 'readOnly' in current && tools !== undefined && !same(previous.readOnly,current.readOnly))
  const source = origin ?? (current && 'source' in current ? current.source : '工作台')
  const enabled = active ?? current?.enabled ?? true
  const [advanced, expand] = useState(!!(item && 'readOnly' in item && item.readOnly.length))
  const [replace, replacing] = useState(!item)
  const [transport, choose] = useState(item && 'transport' in item ? item.transport : 'http')
  function submit(form: FormData) {
    if (overlap || busy) return
    if (item && !latest) return fail('该条目已移除，无法保存。')
    const name = item?.name ?? String(form.get('name') ?? '').trim()
    if (remove) return save({ section, name, action: 'remove' }, `已移除 ${name}`)
    const base = { section, name, action: item ? 'edit' : 'add', enabled: form.has('enabled') }
    if (skills) return save({ ...base, markdown, source }, '技能已保存')
    const readOnly = String(form.get('readOnly')).split(/[,，\n]/).map(s => s.trim()).filter(Boolean)
    let connection
    if (replace) {
      const endpoint = String(form.get('endpoint')).trim()
      let field = 'parameters'
      try {
        const headers = JSON.parse(String(form.get('parameters') || '{}'))
        field = 'args'
        connection = transport === 'http' ? { url: endpoint, headers } : {
          command: endpoint, args: JSON.parse(String(form.get('args') || '[]')), env: headers,
          cwd: String(form.get('cwd') || '').trim() || undefined,
        }
      } catch {
        expand(true)
        mark(field)
        requestAnimationFrame(() => {
          const input = document.querySelector<HTMLElement>('.cap-editor [name=' + field + ']')
          input?.focus({ preventScroll:true })
          input?.scrollIntoView({block:'center'})
        })
        return
      }
    }
    save({ ...base, connection, readOnly }, 'MCP 服务已保存')
  }
  return <Modal title={(remove ? '移除' : item ? '编辑' : '添加') + title} close={busy ? () => {} : close} dismiss={busy ? () => {} : dirty ? dismiss : close}>
    <form className="sb-editor cap-editor" onChange={() => { touch(true); mark('') }} onSubmit={e => { e.preventDefault(); submit(new FormData(e.currentTarget)) }}>
      <fieldset disabled={busy}>
        {remove ? <p>确定移除「{item!.name}」？工作台将删除这项配置，不影响已经启动的会话。</p> : <>
          {skills ? <>
            <LocalSkills fail={fail} select={(value, active) => { touch(true); setMarkdown(value); from('本机 Pi'); enable(active) }}/>
            <label>导入 SKILL.md<input type="file" accept=".md" onChange={async e => {
              const file = e.target.files?.[0]
              if (file) try { setMarkdown(await file.text()); from('文件'); fail('') } catch { fail('无法读取文件') }
            }}/></label>
            <label>技能内容<textarea data-initial-focus aria-label="技能内容" required rows={10} value={markdown} onChange={e => { setMarkdown(e.target.value); from('工作台') }}
              placeholder={'---\nname: 技能名称\ndescription: 何时使用\n---\n填写 Markdown 正文'}/></label>
            <small>仅保存文本，不导入目录或脚本。调用单文件技能时，正文会发给模型。本机扫描的正文不参与加载。</small>
          </> : <>
            <label>服务名称<input data-initial-focus name="name" required readOnly={!!item} defaultValue={item?.name} placeholder="例如 docs"/></label>
            {item && <><small>连接参数和凭据不回显。不替换时会保留原配置。</small>
              <label className="cap-check"><input type="checkbox" checked={replace} onChange={e => replacing(e.target.checked)}/>替换全部连接参数</label></>}
            {replace && <>
              <label>连接方式<select aria-label="连接方式" value={transport} onChange={e => choose(e.target.value as Service['transport'])}>
                <option value="http">Streamable HTTP</option><option value="stdio">本地 stdio</option>
              </select></label>
              {transport === 'http' ? <label key="http">服务地址<input type="url" required name="endpoint" placeholder="https://example.org/mcp"/></label> : <>
                <label>启动命令<input required name="endpoint" placeholder="可执行文件路径"/></label>
              </>}
            </>}
            <details className="sb-options" open={advanced} onToggle={e => expand(e.currentTarget.open)}>
              <summary>连接凭据与高级参数</summary>
              <div>
              {replace && <>
                {transport === 'stdio' && <>
                  <label>命令参数（JSON 数组）<textarea rows={2} name="args" placeholder={'["server.js"]'}/>{invalid === 'args' && <span role="alert">命令参数 JSON 格式无效</span>}</label>
                  <label>工作目录<input name="cwd" placeholder="留空使用工作台数据目录"/></label>
                </>}
                <label key={transport + '-parameters'}>{transport === 'http' ? '请求头' : '环境变量'}（JSON 对象）<textarea name="parameters" rows={2} placeholder="{}" spellCheck={false}/>{invalid === 'parameters' && <span role="alert">JSON 格式无效，请填写对象。</span>}</label>
              </>}
            <label>只读工具列表<input name="readOnly" value={tools ?? (current && 'readOnly' in current ? current.readOnly.join(', ') : '')} onChange={e => setTools(e.target.value)} placeholder="以逗号分隔"/></label>
            <small>只对服务声明为只读的工具生效。留空沿用默认行为。</small>
              </div>
            </details>
            {replace && <small>{transport === 'stdio' && '启动命令会在宿主机运行，不受项目副本隔离。'}仅添加可信服务。连接参数明文保存在本机 mcp.json，保存时不会连接。</small>}
          </>}
          <label className="cap-check"><input type="checkbox" name="enabled" checked={enabled} onChange={e => enable(e.target.checked)}/>启用{title}</label>
        </>}
      </fieldset>
      {error}
      {overlap && <div className="cap-warning" role="alert">{skills ? '技能内容' : '只读工具列表'}有冲突。最新值：
        {current && 'readOnly' in current ? current.readOnly.join('、') : savedText}
        <button type="button" onClick={() => { setMarkdown(undefined); from(undefined); setTools(undefined); accept(current) }}>采用最新值</button>
        <button type="button" onClick={() => accept(current)}>保留草稿值</button>
      </div>}
      <footer className="sb-actions"><button type="button" disabled={busy} onClick={close}>取消</button>
        <button type="submit" className={remove ? 'danger' : 'primary'} disabled={busy || !!overlap}>{remove ? '确认移除' : '保存' + title}</button></footer>
    </form>
  </Modal>
}
