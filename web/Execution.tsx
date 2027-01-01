import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { SlidersHorizontal } from 'lucide-react'
import type { LiveView } from '../src/live.ts'
import type { Model } from '../src/model.ts'
import { api, Modal } from './forms.tsx'
import { Formatted } from './history.tsx'
import { Usage } from './Usage.tsx'
import './execution.css'

type Target = { kind: 'mail' | 'run'; id: number | string; modelQueued?: boolean }
const endpoint = ({ kind, id }: Target) => `/live/${kind}/${encodeURIComponent(id)}`

function Notes({ view }: { view: LiveView }) {
  return <div className="sb-events">{view.notes.map((note, index) => {
    const state = note.state === 'active' ? '执行中' : note.state === 'waiting' ? '排队中' : note.state === 'unknown' ? '未确认完成，未自动重发'
      : note.state === 'error' ? '失败' : note.state === 'sent' ? note.requestId ? '已送达' : '完成' : ''
    return <details key={index} open={note.requestId ? true : undefined}>
      <summary>{note.label} <small>{state}</small></summary>
      {note.detail && <pre>{note.detail}</pre>}
    </details>
  })}</div>
}

export function Guide(target: Target) {
  const [message, change] = useState('')
  const [error, fail] = useState('')
  const [busy, sending] = useState(false)
  const request = useRef<string | undefined>(undefined)
  async function send(mode: 'steer' | 'followUp') {
    if (!message.trim() || busy) return
    sending(true)
    try {
      await api(endpoint(target), { mode, text: message, requestId: request.current ??= crypto.randomUUID() })
      request.current = undefined
      change('')
      fail('')
    } catch (e) { fail(String(e)) }
    finally { sending(false) }
  }
  if (target.modelQueued) return null
  return <div className="sb-guide">
    <textarea rows={1} aria-label="执行中补充" placeholder="补充给当前执行者…" disabled={busy} value={message} maxLength={8000}
      onChange={e => { change(e.target.value); request.current = undefined; fail('') }}/>
    {message && <>
      <small>纠正会在本轮工具结束后送达，排队会等当前回答结束。{target.kind === 'run' && '不改写工作要求。'}</small>
      <div><button type="button" disabled={busy} onClick={() => void send('steer')}>纠正方向</button>
        <button type="button" disabled={busy} onClick={() => void send('followUp')}>排队跟进</button></div>
    </>}
    {error && <small role="alert">{error}</small>}
  </div>
}

function Process({ path, active, onSettled }: { path: string; active: boolean; onSettled?: () => void }) {
  const settled = useEffectEvent(() => onSettled?.())
  const [view, show] = useState<LiveView>()
  const [offline, reconnect] = useState(false)
  useEffect(() => {
    let stopped = false
    let timer: number | undefined
    let events: EventSource | undefined
    async function connect() {
      if (stopped) return
      try {
        const response = await fetch('./api' + path, { signal: AbortSignal.timeout(6000) })
        if (stopped) return
        if (response.status === 404 && !active) return
        if (!response.ok) throw Error()
        const snapshot: LiveView = await response.json()
        if (stopped) return
        reconnect(false)
        show(snapshot)
        if (!active) return
        if (snapshot.done) return settled()
        const stream = events = new EventSource('./api' + path + '/stream')
        stream.onmessage = e => {
          const next: LiveView = JSON.parse(e.data)
          if (stopped) return
          show(next)
          if (next.done) {
            stream.close()
            settled()
          }
        }
        stream.onerror = () => {
          // A turn can finish between the snapshot and subscription (HTTP 204).
          if (!stopped && stream.readyState === EventSource.CLOSED) settled()
          stream.close()
          retry()
        }
      } catch { retry() }
    }
    function retry() {
      if (stopped) return
      reconnect(true)
      if (active) timer = window.setTimeout(connect, 850)
    }
    void connect()
    return () => { stopped = true; events?.close(); window.clearTimeout(timer) }
  }, [path, active])
  return <div className="sb-process">
    {active && (view?.phase !== '正在回复' || offline) && <small role="status">{offline ? '等待连接…' : view?.phase ?? '正在准备…'}</small>}
    {view && <Notes view={view}/>}
    {active && view?.text && <div className="mail-answer sb-stream"><Formatted text={view.text}/></div>}
    {!active && !view?.notes.length && <small>{offline ? '过程记录暂不可用' : '无额外过程记录'}</small>}
  </div>
}

function Compact({ path }: { path: string }) {
  const [scheduled, set] = useState<boolean>()
  const [error, fail] = useState('')
  useEffect(() => {
    let disposed = false
    api(path + '/compact').then(r => { if (!disposed) set(r.scheduled) }).catch(e => fail(String(e)))
    return () => { disposed = true }
  }, [path])
  async function toggle() {
    try { set((await api(path + '/compact', { cancel: scheduled })).scheduled); fail('') }
    catch (e) { fail(String(e)) }
  }
  return <div className="sb-compact">
    <button type="button" disabled={scheduled === undefined} aria-pressed={scheduled} onClick={() => void toggle()}>
      {scheduled ? '已安排压缩 · 取消' : '下次从这里继续前压缩'}</button>
    <small>保留原始历史。生成摘要会使用模型额度。</small>
    {error && <small role="alert">{error}</small>}
  </div>
}

export function executionError(message: string) {
  return /^429:\s*\{/.test(message) ? '请求受限（429）。请查看本次用量统计。' : message
}

export function Execution(props: Target & { active: boolean; lab: boolean; compact?: boolean; onSettled?: () => void }) {
  const [open, expand] = useState(false)
  const path = endpoint(props)
  return <div className="sb-execution">
    {props.active && !props.modelQueued && <Process path={path} active onSettled={props.onSettled}/>}
    {props.active && props.kind === 'run' && <Guide {...props}/>}
    {!props.active && <details onToggle={e => expand(e.currentTarget.open)}>
      <summary>执行过程</summary>
      {open && <><Process path={path} active={false}/>{props.compact && <Compact path={path}/>}</>}
    </details>}
    <Usage {...props}/>
  </div>
}

export type TurnOptions = { model?: Model; thinking?: string }
export function TurnPicker({ value, change }: { value?: TurnOptions; change: (next: TurnOptions) => void }) {
  const [open, show] = useState(false)
  const [models, list] = useState<Model[]>([])
  const [error, fail] = useState('')
  function choose() {
    show(true)
    api('/models').then(list).catch(e => fail(String(e)))
  }
  return <>
    <button type="button" className="sb-tune" aria-label="切换模型和思考强度" title="切换模型和思考强度" onClick={choose}>
      <SlidersHorizontal/>{value?.model || value?.thinking ? '已调整' : '模型'}
    </button>
    {open && createPortal(<Modal title="本次回复" close={() => show(false)}>
      <div className="sb-options">
        <label>模型<select aria-label="本次回复模型" value={JSON.stringify(value?.model) ?? ''}
          onChange={e => change({ ...value, model: e.target.value ? JSON.parse(e.target.value) : undefined })}>
          <option value="">跟随成员预设</option>{models.map(m => <option key={JSON.stringify(m)} value={JSON.stringify(m)}>{m.provider} / {m.model}</option>)}
        </select></label>
        <label>思考强度<select aria-label="本次思考强度" value={value?.thinking ?? ''}
          onChange={e => change({ ...value, thinking: e.target.value || undefined })}>
          <option value="">跟随成员预设</option>{['off','minimal','low','medium','high','xhigh','max'].map((v,i) =>
            <option key={v} value={v}>{['关闭','最低','低','中','高','很高','最高'][i]}</option>)}
        </select></label>
        <small>只用于下一次发送，不修改成员配置。可用强度以模型支持为准。</small>
        {error && <small role="alert">{error}</small>}
        <button type="button" onClick={() => show(false)}>完成</button>
      </div>
    </Modal>, document.body)}
  </>
}
