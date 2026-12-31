import { useRef, useState, type ReactNode } from 'react'
import { Globe, RadioTower } from 'lucide-react'
import type { NetworkView } from '../src/network.ts'
import type { Model } from '../src/model.ts'
import { api } from './forms.tsx'

const modes = { system: '跟随系统', custom: '自定义代理', direct: '直连' }
const local = 'localhost,127.0.0.1,::1'
const key = (m: Model) => JSON.stringify([m.provider, m.model])

export type NetworkDraft = { mode?: NetworkView['mode']; address?: string; bypass?: string }
export function NetworkPanel({ network, models, preferred, revision, busy, save, changes, update, feedback }: {
  network: NetworkView; models?: Model[]; preferred: Model | null; revision: string; busy: boolean; save: (data: object) => Promise<void>
  changes: NetworkDraft; update: (changes: NetworkDraft) => void; feedback?: ReactNode
}) {
  const { mode = network.mode, address = '', bypass = network.noProxy ?? local } = changes
  const details = useRef<HTMLDetailsElement>(null)
  const [model, pick] = useState('')
  const [testing, check] = useState(false)
  const [result, report] = useState('')
  const [error, fail] = useState('')
  const target = models?.find(m => key(m) === (model || (preferred && key(preferred)))) ?? models?.[0]
  const custom = mode === 'custom'
  const dirty = mode !== network.mode || (custom && (!!address || bypass !== network.noProxy))
  const draft = custom ? { mode, url: address.trim() || undefined, noProxy: bypass } : { mode }
  const disabled = busy || testing
  async function probe() {
    check(true); report(''); fail('')
    try {
      const { host, status, ms } = await api('/capabilities/network/test', { revision, network: draft, target })
      report(`${host} 返回 HTTP ${status} · ${ms} 毫秒。仅测试网络，不代表模型已授权。`)
    } catch (e) { fail(String(e)) }
    finally { check(false) }
  }
  return <form className="panel cap-network" data-config="network" onChange={() => { report(''); fail('') }}
    onSubmit={e => { e.preventDefault(); void save(draft) }}>
    <h2><Globe/>网络代理</h2>
    <p>用于工作和对话的模型请求。保存后从新会话生效，不改变 MCP 服务和项目副本的网络。</p>
    <div className="network-modes" role="group" aria-label="代理方式">
      {(Object.keys(modes) as NetworkView['mode'][]).map(m => <button type="button" key={m} disabled={disabled} aria-pressed={m === mode}
        onClick={() => {
          if (m !== mode) details.current!.open = true
          update({ ...changes, mode: m }); report(''); fail('')
        }}>{modes[m]}</button>)}
    </div>
    {custom ? <div className="cap-fields">
        <label>代理地址<input aria-label="代理地址" type="password" autoComplete="new-password" disabled={disabled} required={!network.address}
          value={address} placeholder={network.address ? '留空保留已保存的地址和凭据' : 'http://127.0.0.1:7897'} onChange={e => update({ ...changes, address: e.target.value })}/>
          <small>{network.address && !address ? `已保存：${network.address}${network.authenticated ? '（含凭据）' : ''}` : '支持 HTTP / HTTPS，凭据明文保存在本机。'}</small></label>
        <label>不使用代理的地址<input aria-label="不使用代理的地址" disabled={disabled} value={bypass} placeholder="留空则全部走代理" onChange={e => update({ ...changes, bypass: e.target.value })}/>
          <small>域名或 IP，用逗号分隔。</small></label>
      </div> : <p>{mode === 'system' ? '使用服务进程的 HTTP_PROXY、HTTPS_PROXY 和 NO_PROXY。未设置时直连。' : '忽略服务进程中的代理设置，直接连接模型服务。'}{network.mode === 'custom' && '保存后会移除自定义代理地址和凭据。'}</p>}
    <details ref={details}><summary>网络连通性测试（按当前填写探测，不消耗额度）</summary>
    <div className="network-test">
      <label>测试模型<select aria-label="测试模型" disabled={!target || disabled} value={target ? key(target) : ''} onChange={e => pick(e.target.value)}>
        {!target && <option value="">暂无可用模型</option>}
        {models?.map(m => <option key={key(m)} value={key(m)}>{m.provider} / {m.model}</option>)}
      </select></label>
      <button type="button" disabled={!target || disabled} onClick={probe}><RadioTower/>{testing ? '测试中…' : '测试连接'}</button>
    </div>
    <p>按当前填写的设置访问服务首页，不发送模型密钥或对话，不调用模型。</p>
    {result && <p role="status">{result}</p>}{error && <div role="alert">{error}</div>}
    </details>
    {feedback}
    <footer><small>{dirty ? '代理更改尚未保存' : `当前：${modes[network.mode]}`}</small>
      <button className="primary" type="submit" disabled={disabled || !dirty}>保存代理</button></footer>
  </form>
}
