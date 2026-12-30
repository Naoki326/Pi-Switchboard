import { useState } from 'react'
import type { Approval } from '../src/model.ts'
import { api } from './forms.tsx'

export function ApprovalRequest({ item, refresh }: { item: Approval; refresh: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  async function answer(approved: boolean | 'topic') {
    setBusy(true)
    try {
      if (approved === 'topic') await api('/mail/' + item.topicId + '/tools', { confirmTools: false })
      else await api('/approvals/' + item.id, { approved })
    } catch (error) {
      fail(String(error))
      setBusy(false)
    }
    await refresh()
  }
  const internal = item.server === 'pi-switchboard'
  const title = internal ? '工作台操作待确认' : '外部操作待确认'
  const create = internal && item.tool === 'agent_create'
  const trial = create && typeof item.args.trial === 'string' ? item.args.trial : ''
  return <section className="notice approval" aria-label={title}>
    <strong>{create ? '添加成员 · ' + String(item.args.name) : title + ' · ' + item.server + ' / ' + item.tool}</strong>
    <p title={item.source}>{internal ? item.source.replace(/ · [0-9a-f-]{36}$/, '') : item.source}</p>
    {create ? <>
      <p>{String(item.args.role)}</p>
      {trial && <p>模拟接单：{trial}（仅调用模型，不使用工具，可能产生费用）</p>}
      <details><summary>核对个人指令和配置</summary><pre>{JSON.stringify(item.args, null, 2)}</pre></details>
    </> : <>
      {item.description && <p>{item.description}</p>}
      <pre>{JSON.stringify(item.args, null, 2)}</pre>
    </>}
    <div className="line">
      <button disabled={busy} onClick={() => answer(false)}>拒绝</button>
      <button className="primary" disabled={busy} onClick={() => answer(true)}>{create ? trial ? '创建并试单' : '确认创建' : '仅允许这一次'}</button>
      {item.topicId !== undefined && <button className="allow-topic" disabled={busy} onClick={() => answer('topic')}>本话题全部允许</button>}
    </div>
    {error && <div role="alert">{error}</div>}
  </section>
}
