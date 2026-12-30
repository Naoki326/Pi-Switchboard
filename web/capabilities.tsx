import { useEffect, useState } from 'react'
import { BookOpen, Check, Cpu, FileText, HardDrive, Plug, Plus, Puzzle, Radio, SlidersHorizontal, Trash2, Workflow, Wrench } from 'lucide-react'
import type { Capabilities, PiSettings, Skill, Service } from '../src/capabilities.ts'
import { NetworkPanel } from './network.tsx'
import { StoragePanel } from './StoragePanel.tsx'
import { Workflows } from './workflows.tsx'
import { Events } from './events.tsx'
import type { Desk, Model } from '../src/model.ts'
import { api, Modal } from './forms.tsx'
import { Builtins, Discover, Extensions, LocalSkills, Toggle } from './discovery.tsx'
import './capabilities.css'

const tabs = [['settings', '模型与运行', SlidersHorizontal], ['tools', '内置工具', Wrench],
  ['skills', '技能', BookOpen], ['mcp', 'MCP 服务', Plug], ['extensions', '扩展', Puzzle], ['storage', '存储', HardDrive],
  ['events', '事件', Radio], ['workflows', '工作流', Workflow]] as const
type Editor = { section: 'skills' | 'mcp'; item?: Skill | Service; remove?: boolean }
const thinking = { auto: 'Pi 默认', off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高' }
const modelId = ({ provider, model }: Model) => JSON.stringify({ provider, model })

export function CapabilitiesPage({ desk, tab, focus }: { desk: Desk; tab?: string; focus?: string }) {
  const [data, setData] = useState<Capabilities>()
  const [models, list] = useState<Model[]>()
  const [modelError, setModelError] = useState('')
  useEffect(() => { api('/models').then(list).catch(e => setModelError(String(e))) }, [])
  const section = tabs.find(([name]) => name === tab)?.[0] ?? 'settings'
  const [editor, edit] = useState<Editor>()
  const [message, notify] = useState('')
  const [networkStatus, setNetworkStatus] = useState<{ saved?: boolean; error?: string }>({})
  const [error, fail] = useState('')
  const [busy, saving] = useState(false)
  useEffect(() => { api('/capabilities').then(setData).catch(e => fail(String(e))) }, [])
  async function save(change: object, status: string) {
    saving(true)
    const network = 'section' in change && change.section === 'network'
    setNetworkStatus({})
    fail('')
    notify('')
    try {
      setData(await api('/capabilities', { ...change, revision: data!.revision }))
      edit(undefined)
      if (network) setNetworkStatus({ saved: true })
      else notify(status)
    } catch (e) {
      if (network) setNetworkStatus({ error: String(e) })
      else fail(String(e))
    } finally { saving(false) }
  }
  function open(next?: Editor) {
    edit(next)
    fail('')
    notify('')
  }
  if (!data) return error ? <div role="alert">{error}</div> : <p role="status">正在加载能力配置…</p>
  const skills = section === 'skills'
  const items = skills ? data.skills : data.services
  const title = skills ? '技能' : 'MCP 服务'
  return <section className="capabilities">
    <div className="cap-nav" role="group" aria-label="能力类别">
      <h1>能力</h1>
      {tabs.map(([key, label, Icon]) => <button key={key} aria-pressed={key === section} disabled={busy}
        onClick={() => { location.hash = 'capabilities/' + key; open() }}><Icon/>{label}</button>)}
    </div>
    <div className="cap-content">
    {!editor && error && <div role="alert">{error}</div>}
    {message && <div className="cap-saved" role="status"><Check/>{message}</div>}
    <div hidden={section !== 'settings'}>
      <Runtime models={models} error={modelError} settings={data.settings} busy={busy} changed={() => notify('')}
        save={settings => save({ section: 'settings', settings }, '运行设置已保存')} />
      <NetworkPanel key={JSON.stringify(data.network)} network={data.network} revision={data.revision}
        models={models} preferred={data.settings.defaultModel} busy={busy}
        changed={() => setNetworkStatus({})} save={network => save({ section: 'network', network }, '')} />
      {networkStatus.error && <div role="alert">{networkStatus.error}</div>}
      {networkStatus.saved && <div className="cap-saved" role="status"><Check/>网络代理已保存</div>}
    </div>
    {section === 'storage' && <StoragePanel/>}
    {section === 'workflows' && <Workflows desk={desk} focus={focus}/>}
    {section === 'events' && <Events desk={desk}/>}
    {section === 'tools' && <Builtins data={data} busy={busy} save={save}/>}
    {section === 'extensions' && <Extensions data={data} busy={busy} save={save}/>}
    {(section === 'skills' || section === 'mcp') && <section className="panel cap-list">
      <header><h2>{title} <small>{items.filter(item => item.enabled).length} / {items.length} 已启用</small></h2>
        <button className="primary" disabled={busy} onClick={() => open({ section })}><Plus/>{skills ? '添加技能' : '添加 MCP 服务'}</button>
      </header>
      <p>{skills ? '导入单文件 SKILL.md。成员先看到技能名称和说明，需要时再加载正文。' :
        '内置服务直接管理工作台，不需要填写连接。内置和外部工具都遵循私聊话题授权。「连接并发现」仅列出工具，不调用。'}</p>
      {!items.length && <div className="cap-empty">{skills ? <BookOpen/> : <Plug/>}<strong>{skills ? '还没有技能' : '还没有 MCP 服务'}</strong>
        <span>{skills ? '把常用的工作方法整理成技能，供团队复用。' : '可接入 HTTP 或本地 stdio 服务。'}</span></div>}
      {items.map(item => <div className="cap-item" key={item.name}>
        <div><h3>{item.name}</h3><p>{'description' in item ? item.description : item.transport === 'builtin' ?
          '工作台内置 · 管理成员、能力、工作和自动化。私聊默认全部允许，工作执行中的管理操作需确认。' :
          `${item.transport === 'http' ? 'HTTP' : '本地 stdio'} · ${item.readOnly.length ? '只读免确认：' + item.readOnly.join('、') : '逐次确认'}`}</p>
          {'markdown' in item && <small>{item.source} · {item.version}</small>}</div>
        <div className="cap-controls">
          <Toggle label={item.name} checked={item.enabled} busy={busy} update={enabled =>
            save({ section, name: item.name, action: 'edit', enabled }, `${item.name} 已${enabled ? '启用' : '停用'}`)} />
          {!skills && item.enabled && <Discover key={data.revision} name={item.name} section="mcp" revision={data.revision}/>}
          {(!('transport' in item) || item.transport !== 'builtin') && <>
            <button disabled={busy} onClick={() => open({ section, item })}>编辑</button>
            <button className="quiet danger" aria-label={'移除 ' + item.name} disabled={busy} onClick={() => open({ section, item, remove: true })}><Trash2/></button>
          </>}
        </div>
      </div>)}
    </section>}
    {editor && <CapabilityEditor editor={editor} busy={busy} close={() => open()} save={save} error={error} fail={fail}/>}
    </div>
  </section>
}

function Runtime({ settings, save, changed, busy, models, error }: {
  models?: Model[]; error: string; settings: PiSettings; save: (v: PiSettings) => void; changed: () => void; busy: boolean
}) {
  const [draft, set] = useState(settings)

  function update(patch: Partial<PiSettings>) { changed(); set({ ...draft, ...patch }) }
  const current = draft.defaultModel ? modelId(draft.defaultModel) : ''
  const dirty = JSON.stringify(settings) !== JSON.stringify(draft)
  return <form className="cap-runtime" onSubmit={e => { e.preventDefault(); save(draft) }}>
    <section className="panel">
      <h2><Cpu/>模型与执行</h2><p>设置由所有成员共用，从新会话开始生效。</p>
      <div className="cap-fields">
        <label>新成员默认模型<select aria-label="新成员默认模型" disabled={!models || busy} value={current}
          onChange={e => update({ defaultModel: e.target.value ? JSON.parse(e.target.value) : null })}>
          <option value="">创建成员时选择</option>
          {current && !models?.some(m => modelId(m) === current) && <option value={current}>{draft.defaultModel!.model}（未找到）</option>}
          {models?.map(m => <option value={modelId(m)} key={modelId(m)}>{m.provider} / {m.model}</option>)}
        </select><small>{error || (models ? `Pi 提供 ${models.length} 个模型，不更改已有成员。` : '正在读取 Pi 模型…')}</small></label>
        <label>思考强度<select aria-label="思考强度" value={draft.thinking} disabled={busy}
          onChange={e => update({ thinking: e.target.value as PiSettings['thinking'] })}>
          {Object.entries(thinking).map(([value, label]) => <option key={value} value={value}>{label}{value !== 'auto' && ` · ${value}`}</option>)}
        </select><small>Pi 会按模型支持的档位调整。</small></label>
      </div>
      {([['compaction', '自动压缩上下文', '会话接近上下文上限时，用模型总结较早的内容。'],
        ['retry', '失败后自动重试', '遇到可恢复的模型错误时由 Pi 重试，可能产生额外费用。']] as const).map(([key, name, description]) =>
        <div className="cap-item" key={key}><div><strong>{name}</strong><p>{description}</p></div>
          <Toggle label={name} busy={busy} checked={draft[key]} update={v => update({ [key]: v })}/>
        </div>)}
    </section>
    <section className="panel">
      <h2><FileText/>通用指令</h2>
      <p>追加到所有成员的工作和对话中，不替代各自的职责。请勿填写密钥。</p>
      <textarea aria-label="通用指令" rows={4} disabled={busy} value={draft.instructions} onChange={e => update({ instructions: e.target.value })}
        placeholder="例如：用简体中文回复；修改代码后，说明运行了哪些测试。"/>
    </section>
    <footer><span>{dirty ? '有未保存的更改' : '仅用于此工作台，不修改个人 Pi 配置。'}</span>
      <button type="submit" disabled={!dirty || busy} className="primary">{busy ? '保存中…' : '保存设置'}</button></footer>
  </form>
}

function CapabilityEditor({ editor, busy, close, save, error, fail }: {
  editor: Editor; busy: boolean; close: () => void; save: (data: object, status: string) => void; error: string; fail: (message: string) => void
}) {
  const { item, section, remove } = editor
  const skills = section === 'skills'
  const title = skills ? '技能' : ' MCP 服务'
  const [markdown, setMarkdown] = useState(item && 'markdown' in item ? item.markdown : '')
  const [source, from] = useState<Skill['source']>(item && 'source' in item ? item.source : '工作台')
  const [enabled, enable] = useState(item?.enabled ?? true)
  const [replace, replacing] = useState(!item)
  const [transport, choose] = useState(item && 'transport' in item ? item.transport : 'http')
  function submit(form: FormData) {
    const name = item?.name ?? String(form.get('name') ?? '').trim()
    if (remove) return save({ section, name, action: 'remove' }, `已移除 ${name}`)
    const base = { section, name, action: item ? 'edit' : 'add', enabled: form.has('enabled') }
    if (skills) return save({ ...base, markdown, source }, '技能已保存')
    const readOnly = String(form.get('readOnly')).split(/[,，\n]/).map(s => s.trim()).filter(Boolean)
    let connection
    if (replace) {
      const endpoint = String(form.get('endpoint')).trim()
      try {
        const headers = JSON.parse(String(form.get('parameters') || '{}'))
        connection = transport === 'http' ? { url: endpoint, headers } : {
          command: endpoint, args: JSON.parse(String(form.get('args') || '[]')), env: headers,
          cwd: String(form.get('cwd') || '').trim() || undefined,
        }
      } catch { return fail('请检查参数的 JSON 格式') }
    }
    save({ ...base, connection, readOnly }, 'MCP 服务已保存')
  }
  return <Modal title={(remove ? '移除' : item ? '编辑' : '添加') + title} close={busy ? () => {} : close}>
    <form className="sb-editor" onSubmit={e => { e.preventDefault(); submit(new FormData(e.currentTarget)) }}>
      <fieldset disabled={busy}>
        {remove ? <p>确定移除「{item!.name}」？工作台将删除这项配置，不影响已经启动的会话。</p> : <>
          {skills ? <>
            <LocalSkills fail={fail} select={(value, active) => { setMarkdown(value); from('本机 Pi'); enable(active) }}/>
            <label>导入 SKILL.md<input type="file" accept=".md" onChange={async e => {
              const file = e.target.files?.[0]
              if (file) try { setMarkdown(await file.text()); from('文件'); fail('') } catch { fail('无法读取文件') }
            }}/></label>
            <label>技能内容<textarea aria-label="技能内容" required rows={10} value={markdown} onChange={e => { setMarkdown(e.target.value); from('工作台') }}
              placeholder={'---\nname: 技能名称\ndescription: 何时使用\n---\n填写 Markdown 正文'}/></label>
            <small>仅保存文本，不会导入关联目录或脚本。技能正文会发送给调用它的模型。</small>
          </> : <>
            <label>服务名称<input name="name" required readOnly={!!item} defaultValue={item?.name} placeholder="例如 docs"/></label>
            {item && <><small>连接参数和凭据不回显。不替换时会保留原配置。</small>
              <label className="cap-check"><input type="checkbox" checked={replace} onChange={e => replacing(e.target.checked)}/>替换全部连接参数</label></>}
            {replace && <>
              <label>连接方式<select aria-label="连接方式" value={transport} onChange={e => choose(e.target.value as Service['transport'])}>
                <option value="http">Streamable HTTP</option><option value="stdio">本地 stdio</option>
              </select></label>
              {transport === 'http' ? <label key="http">服务地址<input type="url" required name="endpoint" placeholder="https://example.org/mcp"/></label> : <>
                <label>启动命令<input required name="endpoint" placeholder="可执行文件路径"/></label>
                <label>命令参数（JSON 数组）<textarea rows={2} name="args" placeholder={'["server.js"]'}/></label>
                <label>工作目录<input name="cwd" placeholder="留空使用工作台数据目录"/></label>
              </>}
              <label key={transport + '-parameters'}>{transport === 'http' ? '请求头' : '环境变量'}（JSON 对象）<textarea name="parameters" rows={2} placeholder="{}" spellCheck={false}/></label>
              <small>{transport === 'stdio' && '启动命令会在宿主机运行，不受项目副本隔离。'}仅添加可信服务。连接参数明文保存在本机 mcp.json，保存时不会连接。</small>
            </>}
            <label>免确认的只读工具<input name="readOnly" defaultValue={item && 'readOnly' in item ? item.readOnly.join(', ') : ''} placeholder="以逗号分隔，留空则逐次确认"/></label>
            <small>工作和逐次确认的私聊中，工具还需服务声明为只读才免确认。独立私聊默认全部允许。</small>
          </>}
          <label className="cap-check"><input type="checkbox" name="enabled" checked={enabled} onChange={e => enable(e.target.checked)}/>启用{title}</label>
        </>}
      </fieldset>
      {error && <div role="alert">{error}</div>}
      <footer className="sb-actions"><button type="button" disabled={busy} onClick={close}>取消</button>
        <button type="submit" className={remove ? 'danger' : 'primary'} disabled={busy}>{remove ? '确认移除' : '保存' + title}</button></footer>
    </form>
  </Modal>
}
