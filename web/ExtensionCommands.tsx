import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Puzzle } from 'lucide-react'
import type { extensionControls, ExtensionFlags, FlagChange } from '../src/extension-controls.ts'
import type { ExtensionInfo } from '../src/extensions.ts'
import type { Agent } from '../src/model.ts'
import { api } from './forms.tsx'
import { PluginDialog, useExtensionOperation } from './ExtensionDialog.tsx'

type Catalog = Pick<ReturnType<typeof extensionControls>, 'switches' | 'shortcuts'> & {
  commands: ExtensionInfo['commands']
}
type ExtensionAction = { command: string } | { flag: FlagChange } | { shortcut: string }
export type ExtensionResult = Catalog & {
  flags: ExtensionFlags
  status: string[]
  notices: string[]
  codexFast?: boolean
  editorText?: string
}

export type DraftOperation = (draft: { editorText: string; draftId?: string; codexFast?: boolean }) => Promise<ExtensionResult | undefined>

type Props = {
  path: string
  version?: string
  agent?: Agent
  presetId?: string | null
  status?: string[]
  flags?: ExtensionFlags
  disabled?: boolean
} & ({ refresh: () => void } | { runDraft: (execute: DraftOperation) => ReturnType<DraftOperation> })

export function ExtensionCommands(props: Props) {
  const { path, version, agent, presetId } = props
  const scope = [location.hash, path, version, agent?.id, presetId, presetId ?? agent?.defaultPresetId]
  return <ExtensionBar key={JSON.stringify(scope)} {...props}/>
}

function ExtensionBar(props: Props) {
  const { path, version, presetId, status, disabled } = props
  const [catalog, setCatalog] = useState<Catalog>()
  const [catalogError, setCatalogError] = useState('')
  const [flags, setFlags] = useState(props.flags)
  useEffect(() => setFlags(props.flags), [props.flags])
  useEffect(() => {
    if (!version) return
    let active = true
    api(path, { catalog: true, presetId }).then(
      data => { if (active) setCatalog(data) },
      error => { if (active) setCatalogError(String(error)) },
    )
    return () => { active = false }
  }, [path, version, presetId])

  const [open, setOpen] = useState(false)
  const [command, setCommand] = useState('')
  const [editorText, setEditorText] = useState('')
  const operation = useExtensionOperation<ExtensionResult | { done: true }>('panel')
  const [result, setResult] = useState<ExtensionResult>()
  const [feedback, setFeedback] = useState<{ kind: 'pending' | 'notice' | 'error'; text: string }>()
  const busy = feedback?.kind === 'pending'
  const input = useRef<HTMLInputElement>(null)
  const plugins = useRef<HTMLButtonElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (busy) return
    if (open) input.current?.focus({ preventScroll: true })
    else if (trigger.current) (trigger.current.isConnected ? trigger.current : plugins.current)?.focus({ preventScroll: true })
  }, [busy, open])

  function close() {
    operation.discard()
    setOpen(false)
    if (busy) setFeedback(undefined)
  }

  function prefill(name: string) {
    setCommand(`/${name} `)
    setOpen(true)
    setFeedback(undefined)
    input.current?.focus()
  }

  async function run(action?: ExtensionAction) {
    if (busy || disabled) return
    if (!action) setOpen(true)
    const pending = { kind: 'pending', text: action ? '正在运行插件…' : '正在读取插件…' } as const
    setFeedback(pending)
    try {
      const execute: DraftOperation = async ({ editorText, ...draft }) => {
        const draftCommand = 'runDraft' in props && action && 'command' in action ? action.command.split(/\s/, 1)[0] : undefined
        const result = await operation.run(api(path, {
          ...action, presetId, ...draft,
          ...(!action || !('flag' in action) ? { interactive: true, editorText } : {}),
        }), draftCommand)
        if (result && !('done' in result)) return result
      }
      const response = 'runDraft' in props ? await props.runDraft(execute) : await execute({ editorText })
      if (!response) {
        setFeedback(current => current === pending ? undefined : current)
        return
      }
      if ('refresh' in props && response.editorText !== undefined) {
        setEditorText(response.editorText)
        setOpen(true)
      }
      setResult(response)
      setFlags(response.flags)
      if (action && 'refresh' in props) props.refresh()
      const done = !action || 'flag' in action ? '' : 'command' in action ? '命令已运行。' : '快捷操作已运行。'
      setFeedback({ kind: 'notice', text: response.notices.join('\n') || done })
      if (action && 'command' in action) setCommand('')
    } catch (e) {
      setFeedback({ kind: 'error', text: e instanceof Error ? e.message : String(e) })
    }
  }

  const commands = result?.commands ?? catalog?.commands
  const summary = status?.join(' · ')
  const details = [...new Set([...(status ?? []), ...(result?.status ?? [])])].join('\n')
  const message = feedback?.text || (!result && catalogError)
  return <div className="line extension-entry" onClickCapture={e => {
    const button = (e.target as HTMLElement).closest('button')
    if (button && e.currentTarget.contains(button)) trigger.current = button
  }}>
    <button type="button" ref={plugins} aria-label="插件" title="插件" aria-haspopup="dialog" disabled={disabled || busy} onClick={() => void run()}>
      <Puzzle/><span>插件</span>
    </button>
    {catalog && !open && <div className="extension-actions" role="group" aria-label="插件快捷操作">
      {catalog.switches.map(item => {
        const enabled = flags?.[item.id] ?? item.enabled
        const label = `--${item.name}`
        return <button type="button" key={`flag:${item.id}`} aria-label={label} aria-pressed={enabled}
          title={[item.owner, item.description].filter(Boolean).join(' · ')} disabled={disabled || busy}
          onClick={() => void run({ flag: { id: item.id, enabled: !enabled } })}>
          <span className="cut">{label}</span>{enabled ? '开' : '关'}
        </button>
      })}
      {catalog.shortcuts.map(item => <button type="button" key={`shortcut:${item.id}`} aria-label={item.name}
        title={[item.owner, item.name, item.description].filter(Boolean).join(' · ')} disabled={disabled || busy}
        onClick={() => void run({ shortcut: item.id })}>
        <span className="cut">{item.description || item.name}</span>
      </button>)}
      {catalog.commands.map(c => <button type="button" key={`command:${c.name}`} title={c.description} aria-haspopup="dialog"
        disabled={disabled || busy} onClick={() => prefill(c.name)}><span className="cut">/{c.name}</span></button>)}
    </div>}
    {summary && <small className="extension-summary cut" title={summary}>{summary}</small>}
    {!open && message && <small className="extension-feedback" role={feedback?.kind === 'error' || !feedback ? 'alert' : 'status'}>{message}</small>}
    {open && <PluginDialog title="Pi 插件" close={close}>
      <div className="sb-editor extension-commands">
        <small>输入「/命令 参数」或点选命令后补充参数。运行命令不会发送消息。</small>
        <form onSubmit={e => {
          e.preventDefault()
          e.stopPropagation()
          void run({ command: command.trim() })
        }}>
          <div className="line">
            <input className="flex" ref={input} data-initial-focus aria-label="插件命令" placeholder="/命令 参数"
              autoComplete="off" value={command} readOnly={busy} onChange={e => setCommand(e.target.value)}/>
            <button className="primary" type="submit" disabled={busy || !/^\/\S/.test(command.trim())}>运行</button>
          </div>
        </form>
        {'refresh' in props && <label>插件编辑区
          <textarea rows={3} value={editorText} readOnly={busy} onChange={e => setEditorText(e.target.value)}
            placeholder="仅供插件读写，不会修改工作内容"/>
        </label>}
        {feedback?.text && <div role={feedback.kind === 'error' ? 'alert' : 'status'}>{feedback.text}</div>}
        {details && <div className="sb-origin">{details}</div>}
        {commands && <div className="extension-list">
          {!commands.length && <small>当前没有可用命令。</small>}
          {commands.map(c => <button type="button" key={c.name} disabled={busy} onClick={() => prefill(c.name)}>
            <strong>/{c.name}</strong>{c.description && <small>{c.description}</small>}
          </button>)}
        </div>}
      </div>
    </PluginDialog>}
    {operation.dialog}
  </div>
}
