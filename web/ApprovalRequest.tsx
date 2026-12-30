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
  return <section className="notice approval" aria-label="外部操作待确认">
    <strong>外部操作待确认 · {item.server} / {item.tool}</strong>
    <p>{item.source}</p>
    <pre>{JSON.stringify(item.args, null, 2)}</pre>
    <div className="line">
      <button disabled={busy} onClick={() => answer(false)}>拒绝</button>
      <button className="primary" disabled={busy} onClick={() => answer(true)}>仅允许这一次</button>
      {item.topicId !== undefined && <button className="allow-topic" disabled={busy} onClick={() => answer('topic')}>本话题全部允许</button>}
    </div>
    {error && <div role="alert">{error}</div>}
  </section>
}
