import { useEffect, useState } from 'react'
import { CodeXml, FolderCode, Network, Puzzle, RefreshCw, Trash2 } from 'lucide-react'
import type { Capabilities, DiscoveredService, Skill } from '../src/capabilities.ts'
import type { ExtensionInfo, InstalledExtension, LocalExtension } from '../src/extensions.ts'
import { api, Modal } from './forms.tsx'

type Props = { data: Capabilities; busy: boolean; save: (change: object, status: string) => Promise<void> }

export function Toggle({ label, checked, busy, update }: { label: string; checked: boolean; busy: boolean; update: (v: boolean) => void }) {
  return <button type="button" role="switch" className="cap-switch" aria-label={label} aria-checked={checked}
    disabled={busy} onClick={() => update(!checked)}><span/></button>
}

export const files = [
  ['read', '读取文字、图片与截图'], ['ls', '列出目录'], ['grep', '搜索文本'], ['edit', '编辑文件'], ['write', '写入文件'], ['bash', '在断网的独立副本执行命令，已配置 CHROME 时可运行浏览器测试'],
  ['image_gen', '用 Pi 的 ChatGPT 登录生成或编辑图片。提示词和所选参考图会发送到图像服务，消耗订阅额度。'],
]

export function Builtins({ data, busy, save }: Props) {
  function toggle(name: string) {
    return <Toggle label={name} checked={!data.disabled.includes(name)} busy={busy} update={enabled =>
      save({ section: 'tools', name, enabled }, `${name} 已${enabled ? '启用' : '停用'}`)} />
  }
  const skills = data.skills.filter(s => s.enabled).length
  const services = data.services.filter(s => s.enabled).length
  return <div className="cap-runtime">
    <section className="panel cap-list" data-config="codemode">
      <header><h2><CodeXml/>Codemode <small>Pi {data.piVersion} · 工作和对话</small></h2>{toggle('codemode')}</header>
      <p>用 JavaScript 组合当前会话的工具，筛选结果再交给模型。脚本不能直接访问宿主机、网络或额外模型。MCP 调用沿用当前工作或私聊的工具授权。</p>
    </section>
    <section className="panel cap-list">
      <h2><FolderCode/>项目工具 <small>仅限项目副本</small></h2>
      <p>开关对所有成员生效。停用只会移除该工具，例如停用 write 后，bash 仍能写文件。</p>
      <div className="cap-grid">{files.map(([name, description]) => <div className="cap-item" key={name} data-config={name}>
        <div><strong>{name}</strong><p>{description}</p></div>{toggle(name)}
      </div>)}</div>
    </section>
    <details className="panel cap-list" data-config="context">
      <summary><Network/> 按场景自动装配 · 无需手动开关</summary>
      {[
        ['load_skill', skills ? `${skills} 项技能可加载` : '尚未启用技能'],
        ['mcp_list · mcp_call', services ? `${services} 个服务可按需连接` : '尚未启用 MCP 服务'],
        ['read_board · post_board', '在工作中查看和发布黑板消息'],
        ['ask_human', '负责人和直接执行者向你提问'],
        ['consult · request_review', '有其他成员时可咨询，负责人和直接执行者还可邀请复核'],
        ['dispatch_team', '负责人可向其他成员分工'],
      ].map(([name, description]) => <div className="cap-item" key={name}><strong>{name}</strong><p>{description}</p></div>)}
    </details>
  </div>
}

export function Discover({ name, section, revision }: { name: string; section: 'extensions' | 'mcp'; revision: string }) {
  const [result, show] = useState<ExtensionInfo | DiscoveredService>()
  const [error, fail] = useState('')
  const [busy, checking] = useState(false)
  const mcp = section === 'mcp'
  async function inspect() {
    checking(true)
    fail('')
    try { show(await api('/capabilities/discover', { name, revision, section })) }
    catch (e) { fail(String(e)) }
    finally { checking(false) }
  }
  return <>
    <button disabled={busy} onClick={inspect}>{busy ? '检查中…' : mcp ? '连接并发现' : '检查加载'}</button>
    {(result || error) && <Modal title={name} close={() => { show(undefined); fail('') }}>
      <div className="cap-results">
        {error && <div role="alert">{error}</div>}
        {result && <>
          {'events' in result ? <>
            <p>已执行扩展初始化。以下是加载时注册的内容。启用后，可在工作和私聊中运行命令、回答插件提问或操作插件的自定义界面。</p>
            <h3>命令 · {result.commands.length}</h3>
            {result.commands.map(c => <div key={c.name}><strong>/{c.name}</strong><p>{c.description}</p></div>)}
            <p>监听事件：{result.events.join('、') || '无'}</p>
            <h3>启动参数 · {result.flags.length}</h3>
            {result.flags.map(f => <div key={f.name}><strong>--{f.name}</strong><p>{f.description}</p></div>)}
          </> : <p>连接成功{result.version ? ' · 版本 ' + result.version : ''}，未调用工具。</p>}
          <h3>发现 {result.tools.length} 个工具</h3>
          {result.tools.map(t => <div key={t.name}><strong>{t.name}</strong> <small>{'approval' in t ? t.approval ? '按会话授权' : '只读免确认' : t.exposure}</small><p>{t.description}</p></div>)}
        </>}
      </div>
    </Modal>}
  </>
}

function extensionSource(item: LocalExtension) {
  return [item.source, item.version, item.digest.slice(0, 12)].filter(Boolean).join(' · ')
}

export function Extensions({ data, busy, save }: Props) {
  const [local, list] = useState<LocalExtension[]>()
  const [error, fail] = useState('')
  const [scanning, scan] = useState(false)
  const [pending, ask] = useState<{ item: InstalledExtension; action: 'remove' | 'edit' }>()
  const section = 'extensions'
  const { extensions } = data
  const [expanded, expand] = useState(false)
  async function refresh(manual = false) {
    scan(true)
    fail('')
    try {
      const found: LocalExtension[] = await api('/capabilities/local', { section })
      list(found)
      expand(manual || found.some(item => !item.managed && !extensions.some(x => x.digest === item.digest)))
    }
    catch (e) { fail(String(e)) }
    finally { scan(false) }
  }
  useEffect(() => { void refresh() }, [])
  return <div className="cap-runtime">
    <section className="panel cap-list">
      <header><h2><Puzzle/>Pi 扩展 <small>{extensions.filter(e => e.enabled).length} / {extensions.length} 已启用</small></h2>
        <button aria-label="扫描本机" disabled={busy || scanning} onClick={() => refresh(true)}><RefreshCw/>{scanning ? '扫描中…' : '扫描本机'}{local && ` (${local.length})`}</button>
      </header>
      <p>自动扫描本机 Pi 包以及 Pi 和工作台的 extensions 目录，不执行代码。安装后默认停用。Pi 包在原位置加载，保留依赖；单个 .ts 或 .js 文件会复制到工作台。</p>
      {error && <div role="alert">{error}</div>}
      {!extensions.length && <div className="cap-empty"><Puzzle/><strong>尚未安装扩展</strong>
        <button className="primary" disabled={busy || scanning} onClick={() => refresh(true)}>扫描本机可安装扩展</button></div>}
      {extensions.map(item => <div className="cap-item" key={item.name} data-config={item.name}>
        <div><h3>{item.name}</h3><p>{extensionSource(item)} · {item.enabled ? '新会话加载' : '已停用'}</p></div>
        <div className="cap-controls">
          <Toggle label={item.name} checked={item.enabled} busy={busy} update={enabled => enabled ? ask({ item, action: 'edit' }) :
            save({ section, action: 'edit', name: item.name, enabled }, `${item.name} 已停用`)}/>
          {item.enabled && <Discover key={data.revision} section={section} name={item.name} revision={data.revision}/>}
          <button className="quiet danger" aria-label={'移除 ' + item.name} disabled={busy} onClick={() => ask({ item, action: 'remove' })}><Trash2/></button>
        </div>
      </div>)}
      {local && <details className="cap-local" open={expanded} onToggle={e => expand(e.currentTarget.open)}><summary>本机扫描结果 · {local.length}</summary>
        {!local.length && <p>未发现 Pi 包或单文件扩展。</p>}
        {local.map(item => {
          const previous = extensions.find(e => e.name === item.name)
          const installed = previous?.digest === item.digest
          return <div className="cap-item" key={`${item.source}:${item.name}:${item.digest}`}>
            <div><strong>{item.name}</strong><p>{extensionSource(item)}</p></div>
            {item.managed ? <small>工作台内置 Fast，无需安装</small> :
              <button disabled={busy || installed} onClick={() => save({ section, action: 'install', ...item }, `${item.name} 已安装，尚未启用`)}>
                {installed ? '已安装' : previous ? '替换并停用' : '安装'}</button>}
          </div>
        })}
      </details>}
    </section>
    <p className="cap-warning">扩展运行在宿主机，不受项目副本隔离和 MCP 逐次审批约束。「检查加载」也会执行初始化代码。仅启用你信任的代码。</p>
    {pending && <Modal title={pending.item.name} close={() => ask(undefined)}>
      <form className="sb-editor" onSubmit={e => {
        e.preventDefault()
        const { action, item } = pending
        ask(undefined)
        void save({ section, name: item.name, action, enabled: true }, item.name + (action === 'edit' ? ' 已启用' : ' 已移除'))
      }}>
        <p>{pending.action === 'edit' ? '扩展可以读写宿主文件、访问凭据和网络，不受项目隔离与 MCP 审批约束。仅在你已检查并信任此扩展时启用。' : '从工作台移除此扩展，不改动本机的包或原始文件。'}</p>
        <footer><button type="button" onClick={() => ask(undefined)}>取消</button><button type="submit" className="primary">{pending.action === 'edit' ? '信任并启用' : '确认移除'}</button></footer>
      </form>
    </Modal>}
  </div>
}

export function LocalSkills({ select, fail }: { select: (text: string, enabled: boolean) => void; fail: (message: string) => void }) {
  const [skills, list] = useState<Pick<Skill, 'name' | 'description' | 'enabled'>[]>()
  const [busy, loading] = useState(false)
  async function scan(index?: number) {
    loading(true)
    fail('')
    try {
      const result = await api('/capabilities/local', { section: 'skills', index, name: index === undefined ? undefined : skills![index].name })
      if (index === undefined) list(result)
      else select(result.markdown, skills![index].enabled)
    } catch (e) { fail(String(e)) }
    finally { loading(false) }
  }
  return <>
    <button type="button" disabled={busy} onClick={() => scan()}>扫描本机 Pi 技能</button>
    {skills && (skills.length ? <label>本机技能<select aria-label="本机技能" disabled={busy} value="" onChange={e => scan(Number(e.target.value))}>
      <option disabled value="">选择后替换下方内容</option>
      {skills.map((s, i) => <option key={i} value={i}>{s.name} · {s.description}</option>)}
    </select></label> : <small>本机 Pi 的 skills 目录下没有发现技能。</small>)}
  </>
}
