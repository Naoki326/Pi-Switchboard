import { useEffect, useRef, useState } from 'react'
import { Check, Copy, Eye, Plus, RotateCcw, SlidersHorizontal, Star, Trash2 } from 'lucide-react'
import type { Agent, Model } from '../src/model.ts'
import type { Capabilities } from '../src/capabilities.ts'
import { overlay, type MemberProfile, type Options, type Preset } from '../src/choices.ts'
import { api, Modal } from './forms.tsx'
import './profiles.css'

const levels = { auto: 'Pi 默认', off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高' }
const groups = { tools: '内置工具', skills: '技能', services: 'MCP 服务', extensions: '扩展' }
const categories = Object.keys(groups) as (keyof typeof groups)[]
const hints = {
  codemode: '组合当前会话中的可用工具', image_gen: '用 Pi 的 ChatGPT 登录生成或编辑副本图片', read: '读取文字、图片与截图', ls: '浏览目录', grep: '搜索内容', edit: '编辑文件', write: '写入文件', bash: '在隔离副本中运行命令',
}
const modelName = (m: Model) => m.provider + ' / ' + m.model
const state = (on: boolean) => on ? '开启' : '关闭'
function resources(caps: Capabilities) {
  return {
    tools: Object.entries(hints).map(([name, description]) => ({ name, description, enabled: !caps.disabled.includes(name) })),
    skills: caps.skills,
    services: caps.services.map(s => ({ ...s, description: s.transport === 'builtin' ? '工作台管理 · 私聊按话题授权，工作执行时管理操作需确认' : `${s.transport} · ${s.readOnly.length ? '沿用工作台审批规则' : '逐次审批'}` })),
    extensions: caps.extensions.map(e => ({ ...e, description: `${e.source} · ${e.digest.slice(0, 12)}` })),
  }
}

function Mode({ label, value, inherited, set, locked }: {
  label: string; value?: boolean; inherited: boolean; set: (value?: boolean) => void; locked?: boolean
}) {
  return <div className="profile-mode" role="group" aria-label={label}>
    {([undefined, true, false] as const).map(v => {
      const name = v === undefined ? '继承' : state(v)
      return <button type="button" key={name} aria-label={label + ' · ' + name} disabled={locked && v !== undefined}
        title={v === undefined ? '继承 · ' + state(inherited) : name} aria-pressed={value === v} onClick={() => set(v)}>{name}</button>
    })}
  </div>
}

type Context = { profile: MemberProfile; caps: Capabilities; models: Model[] }
type Snapshot = { profile: MemberProfile; draft: MemberProfile }
type EditorProps = {
  agent: Agent; refresh: () => Promise<void>; close: () => void
  initialPresetId?: string | null; onSaved?: () => void
}

async function readContext(path: string): Promise<Context> {
  const [profile, caps, models] = await Promise.all([api(path), api('/capabilities'), api('/models')])
  return { profile, caps, models }
}

function tryPersistDraft(key: string, snapshot?: Snapshot) {
  try {
    if (snapshot) sessionStorage.setItem(key, JSON.stringify(snapshot))
    else sessionStorage.removeItem(key)
  } catch { return }
}

function restore(key: string): Snapshot | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? 'null')
    if (saved?.profile?.revision && saved.draft?.revision === saved.profile.revision && Array.isArray(saved.draft.presets)) return saved
  } catch { return undefined }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

function reapplyLocalChanges<T extends object>(original: T, local: T, latest: T): T {
  const merged = { ...latest }
  for (const key of Object.keys({ ...original, ...local }) as (keyof T)[]) {
    if (same(original[key], local[key])) continue
    if (local[key] === undefined) delete merged[key]
    else merged[key] = local[key]
  }
  return merged
}

function mergeOptions(original: Options, local: Options, latest: Options) {
  const merged = reapplyLocalChanges(original, local, latest)
  const flags = reapplyLocalChanges(original.flags ?? {}, local.flags ?? {}, latest.flags ?? {})
  if (Object.keys(flags).length) merged.flags = flags
  else delete merged.flags
  return merged
}

function conflicts(base: unknown, local: unknown, latest: unknown): boolean {
  if (same(base,local) || same(base,latest) || same(local,latest)) return false
  if (!base || !local || !latest || typeof base !== 'object' || typeof local !== 'object' || typeof latest !== 'object') return true
  const keys = Object.keys({ ...base, ...local, ...latest })
  return keys.some(key => conflicts(Reflect.get(base,key), Reflect.get(local,key), Reflect.get(latest,key)))
}

function byPresetId({ presets, ...profile }: MemberProfile) {
  return { ...profile, presets:Object.fromEntries(presets.map(p => [p.id,p])) }
}

function mergeProfile(original: MemberProfile, local: MemberProfile, latest: MemberProfile): MemberProfile {
  const before = new Map(original.presets.map(p => [p.id, p]))
  const edits = new Map(local.presets.map(p => [p.id, p]))
  const presets = latest.presets.filter(p => !before.has(p.id) || edits.has(p.id)).map(p => {
    const old = before.get(p.id), edit = edits.get(p.id)
    edits.delete(p.id)
    if (!old || !edit) return p
    return { ...reapplyLocalChanges(old, edit, p), options: mergeOptions(old.options, edit.options, p.options) }
  })
  for (const edit of edits.values()) if (!same(before.get(edit.id), edit)) presets.push(edit)
  const merged = reapplyLocalChanges(original, local, latest)
  if (!presets.some(p => p.id === merged.defaultPresetId)) merged.defaultPresetId = null
  return { ...merged, base: mergeOptions(original.base, local.base, latest.base), presets }
}

export function ProfileEditor({ agent, refresh, close, initialPresetId, onSaved }: EditorProps) {
  const [data, load] = useState<Context>()
  const [draft, set] = useState<MemberProfile>()
  const [active, select] = useState<string | null>(initialPresetId ?? null)
  const [tab, show] = useState<'runtime' | keyof typeof groups | 'preview'>('runtime')
  const [changes, filter] = useState(false)
  const [query, search] = useState('')
  const [error, fail] = useState('')
  const [phase, setPhase] = useState<'idle' | 'saving' | 'refreshing' | 'failed'>('idle')
  const [attempt, retry] = useState(0)
  const [pending, review] = useState<Context>()
  const tabs = useRef<HTMLDivElement>(null)
  const busy = phase === 'saving' || phase === 'refreshing'
  const path = '/agents/' + agent.id + '/profile'
  const key = 'sb-draft:profile:' + location.pathname + ':' + agent.id
  useEffect(() => {
    let current = true
    fail('')
    readContext(path).then(context => {
      if (!current) return
      const saved = restore(key)
      const next = saved?.draft ?? context.profile
      load({ ...context, profile: saved?.profile ?? context.profile })
      set(next)
      select(next.presets.some(p => p.id === initialPresetId) ? initialPresetId! : null)
      if (next.revision !== context.profile.revision) {
        fail('配置已在别处更新，请刷新后核对草稿。'); setPhase('failed')
      }
    }).catch(e => { if (current) fail(String(e)) })
    return () => { current = false }
  }, [path, key, attempt, initialPresetId])
  const dirty = !!data && !!draft && !same(data.profile, draft)
  useEffect(() => {
    if (data && draft) tryPersistDraft(key, dirty ? { profile: data.profile, draft } : undefined)
  }, [data, draft, dirty, key])
  useEffect(() => {
    tabs.current?.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest', inline: 'center' })
  }, [tab])
  const title = agent.name + ' · 能力与预设'
  if (!data || !draft) return <Modal title={title} close={close}>
    <div className="profile-loading">{error ? <div role="alert">读取配置失败：{error} <button onClick={() => retry(n => n + 1)}>重试</button></div> : <span role="status">正在读取配置…</span>}</div>
  </Modal>
  const { caps, models, profile } = data
  const preset = draft.presets.find(p => p.id === active)
  const options = preset ? preset.options : draft.base
  const parent: Options = { thinking: caps.settings.thinking, compaction: caps.settings.compaction, retry: caps.settings.retry, ...(preset ? draft.base : {}) }
  const effective = overlay(parent, options)
  const model = preset?.model ?? draft.model
  const catalog = resources(caps)
  const preview = tab === 'preview'
  const runtimeCount = Object.entries(options).filter(([k, value]) => k !== 'flags' && value !== undefined).length + Number(!!preset?.model)
  const count = runtimeCount + Object.keys(options.flags ?? {}).length
  const tabCount = tab === 'runtime' || tab === 'preview' ? runtimeCount : catalog[tab].filter(item => options.flags?.[tab + ':' + item.name] !== undefined).length
  const update = (patch: Partial<Preset>) => set({ ...draft, presets: draft.presets.map(p => p === preset ? { ...p, ...patch } : p) })
  const change = (patch: Options) => {
    const next = { ...options, ...patch }
    for (const key of Object.keys(patch) as (keyof Options)[]) {
      if (next[key] === undefined) delete next[key]
    }
    if (next.flags && !Object.keys(next.flags).length) delete next.flags
    if (preset) update({ options: next })
    else set({ ...draft, base: next })
  }
  const pick = (id: string | null) => { select(id); search(''); filter(false); if (phase !== 'failed') fail('') }
  const create = (copy?: Preset) => {
    const item: Preset = { description: '', options: {}, ...copy, name: copy ? copy.name + ' 副本' : '', id: crypto.randomUUID() }
    set({ ...draft, presets: [...draft.presets, item] }); pick(item.id); show('runtime')
  }
  const remove = () => {
    if (!preset || !confirm('删除这套预设？引用它的工作流需要重新选择。保存后生效。')) return
    set({ ...draft, presets: draft.presets.filter(p => p !== preset), defaultPresetId: draft.defaultPresetId === active ? null : draft.defaultPresetId })
    pick(null)
  }
  const save = async () => {
    const empty = draft.presets.find(p => !p.name.trim())
    if (empty) { pick(empty.id); show('runtime'); fail('请填写预设名称'); return }
    setPhase('saving'); fail('')
    try {
      const saved = await api(path, draft)
      tryPersistDraft(key)
      load({ ...data, profile: saved }); set(saved)
    } catch (e) {
      fail(`保存未成功：${e instanceof Error ? e.message : e}。配置可能已在别处更新。`)
      setPhase('failed'); return
    }
    onSaved?.()
    try { await refresh(); close() }
    catch (e) { fail(`已保存，刷新成员列表失败：${e}`); setPhase('idle') }
  }
  const reload = async () => {
    setPhase('refreshing')
    try {
      const latest = await readContext(path)
      if (conflicts(byPresetId(profile),byPresetId(draft),byPresetId(latest.profile))) {
        review(latest); fail(''); setPhase('idle')
      } else resolve(latest,true)
    } catch (e) { fail(`刷新失败：${e}`); setPhase('failed') }
  }
  function resolve(latest: Context, keep: boolean) {
    const next = keep ? mergeProfile(profile,draft!,latest.profile) : latest.profile
    load(latest); set(next); review(undefined)
    if (active && !next.presets.some(p => p.id === active)) pick(null)
    fail(''); setPhase('idle')
  }
  const discard = () => { tryPersistDraft(key); close() }
  const visible = (key: keyof Options) => !changes || options[key] !== undefined
  const list = tab === 'runtime' || tab === 'preview' ? [] : catalog[tab].filter(item => {
    const key = tab + ':' + item.name
    return (!changes || options.flags?.[key] !== undefined) && (item.name + ' ' + item.description).toLowerCase().includes(query.toLowerCase().trim())
  }).sort((a, b) => Number(b.enabled) - Number(a.enabled))
  return <Modal title={title} dismiss={() => { if (!busy) close() }} close={() => { if (!busy && (!dirty || confirm('放弃未保存的能力和预设修改？'))) discard() }}>
    <div className="profiles" inert={busy}>
      <div className="profile-picker">
        <select aria-label="当前预设" value={active ?? ''} onChange={e => pick(e.target.value || null)}>
          <option value="">{!draft.defaultPresetId && '★ '}成员基础</option>
          {draft.presets.map(p => <option key={p.id} value={p.id}>{draft.defaultPresetId === p.id && '★ '}{p.name || '未命名预设'}</option>)}
        </select>
        <button onClick={() => create()}><Plus/>新建</button>
      </div>
      <aside>
        <button aria-pressed={!preset} onClick={() => pick(null)}><SlidersHorizontal/>成员基础{!draft.defaultPresetId && <Star/>}</button>
        <div className="line"><strong>工作预设 · {draft.presets.length}</strong><button onClick={() => create()}><Plus/>新建预设</button></div>
        <div className="preset-list">{draft.presets.map(p => <button key={p.id} aria-pressed={p === preset} onClick={() => pick(p.id)}>
          <span className="cut">{p.name || '未命名预设'}</span>{p.id === draft.defaultPresetId && <Star/>}
        </button>)}</div>
      </aside>
      <section className="profile-main">
        <div className="profile-meta">
          <div className="line">
            {preset ? <input className="flex" aria-label="预设名称" placeholder="预设名称，例如：设备调试" value={preset.name} onChange={e => update({ name: e.target.value })}/>
              : <h3 className="flex">成员基础</h3>}
            <button className="quiet" aria-pressed={draft.defaultPresetId === active} onClick={() => set({ ...draft, defaultPresetId: active })}>
              <Star/>{draft.defaultPresetId === active ? '默认使用' : '设为默认'}</button>
            {preset && <><button className="quiet" aria-label="复制预设" title="复制预设" onClick={() => create(preset)}><Copy/></button>
              <button className="quiet danger" aria-label="删除预设" title="删除预设" onClick={remove}><Trash2/></button></>}
          </div>
          {preset ? <input aria-label="预设说明" placeholder="适用场景，供协作成员选择预设时参考" value={preset.description} onChange={e => update({ description: e.target.value })}/>
            : <small>继承工作台启用的能力。预设可以重新开启这里关闭的项目，不改变成员身份。</small>}
        </div>
        <div className="profile-tabs" ref={tabs} role="group" aria-label="预设分类">
          <button aria-pressed={tab === 'runtime'} onClick={() => show('runtime')}>模型与指令</button>
          {categories.map(k => <button key={k} aria-pressed={tab === k} onClick={() => { show(k); search('') }}>{groups[k]}</button>)}
          <button aria-pressed={preview} onClick={() => show('preview')}><Eye/>生效预览</button>
        </div>
        {!preview && <div className="profile-filter">
          {tab !== 'runtime' && <input aria-label="搜索能力" className="flex" value={query} placeholder={'搜索' + groups[tab]} onChange={e => search(e.target.value)}/>}
          <label className="cap-check"><input type="checkbox" checked={changes} onChange={e => filter(e.target.checked)}/>仅看已修改 ({tabCount})</label>
        </div>}
        <div className="profile-body" key={tab + active}>
          {preview ? <>
            {preset && <h3>{preset.name}</h3>}
            <p>{modelName(model)} · 思考强度：{levels[effective.thinking!]}</p>
            <p>自动压缩：{state(effective.compaction!)} · 失败重试：{state(effective.retry!)}</p>
            <details><summary>通用与个人指令</summary><p>{[caps.settings.instructions, effective.instructions].filter(Boolean).join('\n\n') || '未添加指令'}</p></details>
            {categories.map(k => {
              const available = catalog[k].filter(item => item.enabled && effective.flags?.[k + ':' + item.name] !== false)
              return <section key={k}><h3>{groups[k]} · {available.length}</h3><p>{available.map(i => i.name).join('、') || '无'}</p></section>
            })}
            <small>以当前工作台配置为准。项目工具仅在项目副本内提供，MCP 仍按工作台规则审批。</small>
          </> : tab === 'runtime' ? <>
            {(!changes || preset?.model) && <label>执行模型<select aria-label="执行模型" value={preset && !preset.model ? '' : modelName(model)} onChange={e => {
              const next = models.find(m => modelName(m) === e.target.value)
              if (preset) update({ model: next }); else if (next) set({ ...draft, model: next })
            }}>
              {preset && <option value="">继承 · {modelName(draft.model)}</option>}
              {!models.some(m => modelName(m) === modelName(model)) && <option value={modelName(model)}>{modelName(model)}（未找到）</option>}
              {models.map(m => <option key={modelName(m)}>{modelName(m)}</option>)}
            </select></label>}
            {visible('thinking') && <label>思考强度<select aria-label="思考强度" value={options.thinking ?? ''} onChange={e => change({ thinking: (e.target.value || undefined) as Options['thinking'] })}>
              <option value="">继承 · {levels[parent.thinking!]}</option>
              {Object.entries(levels).map(([key, name]) => <option key={key} value={key}>{name} · {key}</option>)}
            </select></label>}
            {(['compaction', 'retry'] as const).map(k => {
              const label = k === 'retry' ? '失败自动重试' : '自动压缩上下文'
              return visible(k) && <div className="profile-row" key={k}><div><strong>{label}</strong><small>当前{state(effective[k]!)} · 开启可能增加费用</small></div>
                <Mode label={label} inherited={parent[k]!} value={options[k]} set={v => change({ [k]: v })}/></div>
            })}
            {visible('instructions') && <div><div className="line"><b>个人指令</b><button className="quiet end" disabled={options.instructions === undefined} onClick={() => change({ instructions: undefined })}><RotateCcw/>恢复继承</button></div>
              <textarea aria-label="个人指令" rows={3} placeholder="填写工作方式，不要填写凭据" value={effective.instructions ?? ''} onChange={e => change({ instructions: e.target.value })}/>
              <small>{preset ? '默认继承成员指令。编辑后替换个人部分，清空可不使用个人指令。' : '追加到工作台通用指令之后。'}</small></div>}
            {changes && !runtimeCount && <small>模型与指令没有覆盖项</small>}
          </> : <>
            {tab === 'tools' && <small>工具开关不是文件权限。保留 bash 仍可在项目副本内写入文件。</small>}
            {!list.length && <small>没有符合条件的能力</small>}
            {list.map(item => {
              const key = tab + ':' + item.name
              const inherited = item.enabled && parent.flags?.[key] !== false
              const value = options.flags?.[key]
              return <div className="profile-row" key={key}>
                <div><strong>{item.name}</strong><small>{item.enabled ? (value === undefined ? '继承 · ' : '已指定 · ') + state(value ?? inherited) : '工作台已停用'}</small>
                  <p title={item.description}>{item.description}</p></div>
                <Mode label={item.name} value={value} inherited={inherited} locked={!item.enabled} set={v => {
                  const flags = { ...options.flags }
                  if (v === undefined) delete flags[key]; else flags[key] = v
                  change({ flags })
                }}/></div>
            })}
          </>}
        </div>
      </section>
    </div>
    {error && <div role="alert">{error}
      {(phase === 'failed' || phase === 'refreshing') && <button disabled={busy} onClick={reload}>{busy ? '正在刷新…' : '刷新最新配置并保留草稿'}</button>}
    </div>}
    {pending && <div role="alert"><mark>预设有冲突</mark>。保留草稿会优先采用你改过的值。
      <button onClick={() => resolve(pending,true)}>保留草稿值</button>
      <button onClick={() => resolve(pending,false)}>放弃本地修改</button>
    </div>}
    <footer className="profile-actions"><small role="status">当前覆盖 {count} 项 · 保存后用于新执行</small>
      <button disabled={busy} className="end" onClick={discard}>取消</button>
      <button className="primary" disabled={busy || !!pending || !dirty} onClick={save}><Check/>{phase === 'saving' ? '正在保存…' : '保存全部'}</button>
    </footer>
  </Modal>
}
