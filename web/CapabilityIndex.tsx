import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, BookOpen, HardDrive, Plug, Puzzle, Radio, Search, SlidersHorizontal, Users, Workflow, Wrench, X } from 'lucide-react'
import type { Capabilities } from '../src/capabilities.ts'
import type { Desk } from '../src/model.ts'
import type { WorkflowView } from '../src/workflows.ts'
import type { EventView } from '../src/events.ts'
import { files, Toggle } from './discovery.tsx'
import { api } from './forms.tsx'

const sections = [
  ['settings', '模型与运行', SlidersHorizontal, '运行基座'],
  ['storage', '存储', HardDrive, '运行基座'],
  ['tools', '内置工具', Wrench, '团队装备'],
  ['skills', '技能', BookOpen, '团队装备'],
  ['mcp', 'MCP 服务', Plug, '团队装备'],
  ['extensions', '扩展', Puzzle, '团队装备'],
  ['presets', '工作预设', Users, '团队装备'],
  ['workflows', '工作流', Workflow, '自动化'],
  ['events', '事件', Radio, '自动化'],
] as const
export type Section = typeof sections[number][0]
export function category(tab?: string): Section {
  return sections.find(([key]) => key === tab)?.[0] ?? 'settings'
}
export type Destination = { section: Section; target?: string; presetId?: string }

type Entry = [label: string, keywords?: string, target?: string, presetId?: string]
function catalog(data: Capabilities, desk: Desk): Record<Section, Entry[]> {
  return {
    settings: [['新成员默认模型', '提供商 默认值', 'model'], ['思考强度', '推理 thinking', 'thinking'],
      ['自动压缩上下文', 'compaction', 'compaction'], ['失败后自动重试', 'retry', 'retry'],
      ['通用指令', '提示词 prompt', 'instructions'], ['网络代理', '直连 系统 proxy 地址 连接测试 连通性', 'network']],
    storage: [['自动清理策略', '备份 发布 保留天数 巡检 空间 回收 扫描', 'policy']],
    tools: [['Codemode', '组合工具', 'codemode'], ...files.map(([name, description]): Entry => [name, description, name]),
      ['按场景自动装配', 'load_skill mcp_list mcp_call read_board post_board ask_human consult request_review dispatch_team', 'context']],
    skills: [['添加技能', '导入 SKILL.md'], ...data.skills.map((s): Entry => [s.name, s.description, s.name])],
    mcp: [['添加 MCP 服务', 'stdio HTTP 连接 请求头 环境变量'], ...data.services.map((s): Entry => [s.name, s.transport, s.name])],
    extensions: [['扫描本机', '插件 安装 Pi 包'], ...(data.extensions ?? []).map((x): Entry => [x.name, '插件', x.name])],
    presets: desk.agents.flatMap((a): Entry[] => [[a.name, a.role, String(a.id)],
      ...a.presets?.map((p): Entry => [p.name + ' · ' + a.name, '', String(a.id), p.id]) ?? []]),
    workflows: [['新建工作流', '流程 编排 步骤 条件分支 运行记录']],
    events: [['添加事件', 'Webhook 定时任务 触发记录']],
  }
}

export function CapabilityHeader({ query, search, origin }: { query: string; search: (q: string) => void; origin?: string }) {
  const input = useRef<HTMLInputElement>(null)
  return <header className="cap-head">
    <div>{origin ? <a href={origin}><ArrowLeft/>{origin.startsWith('#mail') ? '回到原话题' : '返回上一页'}</a> : <small>工作台配置</small>}
      <h1>能力与设置</h1><p>管理模型运行、团队共享工具与自动化规则，新会话自动生效。</p></div>
    <div className="cap-search"><Search/>
      <input ref={input} aria-label="搜索能力与设置" placeholder="搜索设置、工具、技能、MCP 或工作流…" value={query}
        onChange={e => search(e.target.value)} onKeyDown={e => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Escape') search('')
          if (e.key === 'Enter') document.querySelector<HTMLButtonElement>('.cap-matches button')?.click()
        }}/>
      {query && <button className="quiet" aria-label="清空搜索" onClick={() => { search(''); input.current?.focus() }}><X/></button>}
    </div>
  </header>
}

export function CategoryNav({ data, section, go, dirty }: {
  data: Capabilities; section: Section; go: (to: Destination) => void; dirty: boolean
}) {
  const nav = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const bar = nav.current!
    const item = bar.querySelector<HTMLElement>('[aria-pressed=true]')!
    if (bar.scrollWidth > bar.clientWidth) bar.scrollLeft = item.offsetLeft - (bar.clientWidth - item.offsetWidth) / 2
  }, [section])
  const count = (items: {enabled: boolean}[]) => `${items.filter(i => i.enabled).length}/${items.length}`
  const badges: Partial<Record<Section,string>> = {
    tools: String(['codemode', ...files.map(([name]) => name)].filter(n => !data.disabled?.includes(n)).length),
    skills: count(data.skills), mcp: count(data.services), extensions: count(data.extensions ?? []),
  }
  return <div ref={nav} className="cap-nav" role="group" aria-label="能力类别">
    {sections.map(([key,label,Icon,group],i) => <div key={key}>
      {sections[i-1]?.[3] !== group && <small>{group}</small>}
      <button aria-pressed={key === section} aria-label={label} onClick={() => go({section:key})}>
        <Icon/>{label}{key === 'settings' && dirty && <i title="有未保存的更改"/>}{badges[key] && <span>{badges[key]}</span>}
      </button>
    </div>)}
  </div>
}

export function Matches({ query, data, desk, go, busy, save }: {
  busy: boolean; save: (update: object, text: string) => Promise<void>
  query: string; data: Capabilities; desk: Desk; go: (to: Destination) => void
}) {
  const [extra, set] = useState<{ events: Entry[]; workflows: Entry[] }>()
  const [error, fail] = useState('')
  useEffect(() => {
    let live = true
    Promise.all([api('/events'), api('/workflows')]).then(([events, flows]: [EventView, WorkflowView]) => {
      if (live) set({ events: events.sources.map(x => [x.name, x.trigger.kind, String(x.id)]),
        workflows: flows.definitions.map(x => [x.name, '', String(x.id)]) })
    }).catch(() => { if (live) fail('未能读取自动化条目，仍可进入分类查看。') })
    return () => { live = false }
  }, [])
  const entries = catalog(data, desk)
  if (extra) { entries.events.push(...extra.events); entries.workflows.push(...extra.workflows) }
  const terms = query.toLowerCase().split(/\s+/)
  function switchFor(section: Section, name?: string) {
    if (!name) return
    const checked = section === 'tools' && name !== 'context' ? !data.disabled.includes(name)
      : (section === 'skills' ? data.skills : section === 'mcp' ? data.services : []).find(x => x.name === name)?.enabled
    if (checked === undefined) return
    return <Toggle label={name} checked={checked} busy={busy} update={enabled =>
      save({ section, name, enabled, action:section === 'tools' ? undefined : 'edit' }, name + (enabled ? ' 已启用' : ' 已停用'))}/>
  }
  const groups = sections.map(([section,label]) => {
    const hits = entries[section].filter(([name, keywords]) => {
      const text = `${label} ${name} ${keywords ?? ''}`.toLowerCase()
      return terms.every(term => text.includes(term))
    })
    if (!hits.length && terms.every(term => label.toLowerCase().includes(term))) hits.push([label])
    return {section,label,hits}
  }).filter(g => g.hits.length)
  return <div className="panel cap-matches">
    <h2 role="status">{groups.length ? '匹配结果' : extra || error ? '没有匹配的设置' : '正在查找…'}</h2>
    {error && <p role="alert">{error}</p>}
    {groups.map(({section,label,hits}) => <section key={section}><h3>{label}</h3>
      {hits.map(([name,,target,presetId]) => <div key={JSON.stringify([name,target,presetId])}>
        <button onClick={() => go({ section,target,presetId })}>{name}</button>{switchFor(section,target)}
      </div>)}
    </section>)}
  </div>
}
