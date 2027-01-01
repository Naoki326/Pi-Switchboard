import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import type { ExtensionPrompt, ExtensionReply } from '../src/extension-dialogs.ts'
import { api } from './forms.tsx'
import { ExtensionTerminal } from './ExtensionTerminal.tsx'
import './extension-dialog.css'

type Step<T> = T | { interaction: ExtensionPrompt }
type Screen = { prompt: ExtensionPrompt; draftCommand?: string; send: (reply: ExtensionReply) => void }
type Operation = { wake?: () => void }

function waitForReply(operation: Operation, prompt: ExtensionPrompt) {
  const interval = prompt.kind === 'custom' ? 200 : 2000
  const remaining = prompt.expiresAt === undefined ? interval : prompt.expiresAt - Date.now()
  return new Promise<void>(resolve => {
    const timer = window.setTimeout(resolve, remaining > 0 ? Math.min(remaining, interval) : 100)
    operation.wake = () => { clearTimeout(timer); resolve() }
  })
}

export function useExtensionOperation<T extends object>(owner: 'panel' | 'desk') {
  const [screen, show] = useState<Screen>()
  const active = useRef<Operation | null>(null)

  function discard() {
    active.current?.wake?.()
    active.current = null
    show(undefined)
  }
  useLayoutEffect(() => {
    if (owner === 'panel') window.addEventListener('pagehide', discard)
    return () => {
      window.removeEventListener('pagehide', discard)
      discard()
    }
  }, [owner])

  async function run(start: Promise<Step<T>> | Step<T>, draftCommand?: string): Promise<T | undefined> {
    const operation: Operation = {}
    active.current = operation
    let pendingPath: string | undefined
    try {
      let step: Step<T> = await start
      while ('interaction' in step) {
        const id: string = step.interaction.id
        const path = '/extension-ui/' + encodeURIComponent(id)
        pendingPath = path
        const queue: ExtensionReply[] = []
        let submitted = false
        function send(reply: ExtensionReply) {
          if (submitted) return
          if (reply.poll && queue.at(-1)?.poll) queue.pop()
          if (!reply.poll && reply.key === undefined) {
            submitted = true
            queue.length = 0
          }
          queue.push(reply)
          operation.wake?.()
        }
        do {
          if (active.current === operation) {
            show({ prompt: step.interaction, draftCommand, send })
            if (!queue.length) await waitForReply(operation, step.interaction)
            operation.wake = undefined
          }
          if (active.current !== operation) {
            if (owner === 'desk') return
            await api(path, { abandon: true }, { keepalive: true })
            return
          }
          step = await api(path, queue.shift() ?? { poll: true })
        } while ('interaction' in step && step.interaction.id === id)
      }
      if (active.current === operation) return step
    } catch (error) {
      if (owner === 'panel' && pendingPath) {
        void api(pendingPath, { abandon: true }, { keepalive: true }).catch(() => {})
      }
      if (active.current === operation) throw error
    } finally {
      if (active.current === operation) discard()
    }
  }
  return { run, discard, dialog: screen && <PromptDialog key={screen.prompt.id} {...screen}/> }
}

export function DeskExtensionPrompt({ prompt, refresh }: { prompt: ExtensionPrompt; refresh: () => void }) {
  const { run, dialog } = useExtensionOperation<{ done: true }>('desk')
  const [error, fail] = useState('')
  const started = useRef(false)
  useEffect(() => {
    if (started.current || document.querySelector('dialog[open]')) return
    started.current = true
    void run({ interaction: prompt }).then(done => { if (done) refresh() }, e => {
      fail(String(e))
      refresh()
    })
  }, [prompt])
  if (error) return <div role="alert" className="extension-reconnect">{error}
    <button type="button" onClick={() => { started.current = false; fail(''); refresh() }}>重新读取插件问题</button>
  </div>
  return dialog
}

export function PluginDialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const node = ref.current!
    const viewport = window.visualViewport
    function fit() {
      if (!viewport) return
      node.style.setProperty('--visible-height', `${viewport.height}px`)
      node.style.top = `${viewport.offsetTop}px`
      node.style.bottom = `${window.innerHeight - viewport.height - viewport.offsetTop}px`
    }
    fit()
    viewport?.addEventListener('resize', fit)
    viewport?.addEventListener('scroll', fit)
    node.showModal()
    node.querySelector<HTMLElement>('[data-initial-focus]')?.focus({ preventScroll: true })
    return () => {
      viewport?.removeEventListener('resize', fit)
      viewport?.removeEventListener('scroll', fit)
      node.close()
    }
  }, [])
  return createPortal(<dialog ref={ref} className="extension-dialog" aria-label={title}
    onCancel={e => { e.preventDefault(); e.stopPropagation(); close() }}
    onKeyDown={e => e.stopPropagation()} onSubmit={e => e.stopPropagation()}>
    <header><h2>{title}</h2><button type="button" aria-label="关闭" onClick={close}><X/></button></header>
    {children}
  </dialog>, document.body)
}

function PromptDialog({ prompt, draftCommand, send }: Screen) {
  const { title, kind, scope, message, placeholder, prefill } = prompt
  const [pending, setPending] = useState(false)
  function answer(reply: ExtensionReply) {
    setPending(true)
    send(reply)
  }
  const cancel = () => answer({ cancel: true })
  const field = { name: 'value', 'aria-label': title, 'data-initial-focus': true, placeholder, defaultValue: prefill, readOnly: pending }
  return <PluginDialog title={title} close={cancel}>
    <form className="sb-editor extension-prompt" aria-busy={pending} onSubmit={e => {
      e.preventDefault()
      e.stopPropagation()
      if (kind === 'confirm') answer({ value: true })
      if (kind === 'input' || kind === 'editor') answer({ value: String(new FormData(e.currentTarget).get('value')) })
    }}>
      {draftCommand && <small>{draftCommand} · 可改写草稿，不会发送消息。</small>}
      {scope && <small>{scope}</small>}
      {message && <p>{message}</p>}
      {kind === 'input' && <input {...field} autoComplete="off"/>}
      {kind === 'editor' && <textarea {...field} rows={8}/>}
      {kind === 'select' && <div className="extension-list">
        {prompt.options?.map((value, i) => <button type="button" key={i} disabled={pending}
          data-initial-focus={i === 0 || undefined} onClick={() => answer({ value })}>{value}</button>)}
      </div>}
      {kind === 'custom' && <ExtensionTerminal lines={prompt.lines ?? []} send={send}/>}
      <footer className="sb-actions">
        {kind === 'custom' && <small>Esc 键交给插件处理</small>}
        <button type="button" disabled={pending} onClick={kind === 'confirm' ? () => answer({ value: false }) : cancel}>
          {kind === 'custom' ? '关闭终端' : '取消'}
        </button>
        {kind !== 'select' && kind !== 'custom' && <button type="submit" className="primary" disabled={pending}
          data-initial-focus={kind === 'confirm' || undefined}>确定</button>}
      </footer>
    </form>
  </PluginDialog>
}
