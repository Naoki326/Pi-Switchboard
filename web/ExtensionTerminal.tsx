import { useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import type { ExtensionReply } from '../src/extension-dialogs.ts'

const palette = [
  '#151820', '#ed7477', '#85cf87', '#ebc86f', '#79a8fa', '#c792ea', '#62ced7', '#c8cbd4',
  '#838897', '#ff9396', '#b0f2af', '#ffdf92', '#a4c1ff', '#e6abff', '#9ff3f2', '#fff',
]

function indexedColor(n: number) {
  if (n < 16) return palette[n]
  if (n >= 232) {
    const grey = 8 + 10 * (n - 232)
    return `rgb(${grey} ${grey} ${grey})`
  }
  const channel = (divisor: number) => {
    const value = Math.floor((n - 16) / divisor) % 6
    return value === 0 ? 0 : 55 + value * 40
  }
  return `rgb(${channel(36)} ${channel(6)} ${channel(1)})`
}

function terminalText(lines: string[]) {
  const text = lines.join('\n')
  const parts: ReactNode[] = []
  let style: CSSProperties = {}
  let inverse = false
  function append(value: string) {
    if (!value) return
    const colors = inverse ? { color: style.backgroundColor ?? palette[0], backgroundColor: style.color ?? palette[7] } : {}
    parts.push(<span key={parts.length} style={{ ...style, ...colors }}>{value}</span>)
  }
  const control = /(?:\x1b\[|\x9b)([\d;]*)m|(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[\s\S]*?(?:\x07|\x1b\\|\x9c|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]|[\x00-\x09\x0b-\x1f\x7f-\x9f]/g
  let offset = 0
  for (const match of text.matchAll(control)) {
    append(text.slice(offset, match.index))
    offset = match.index + match[0].length
    if (match[1] === undefined) continue
    const codes = match[1].split(';').map(Number)
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i]
      if (code === 0) { style = {}; inverse = false }
      else if (code === 1) style.fontWeight = 'bold'
      else if (code === 2) style.opacity = 0.7
      else if (code === 22) { delete style.fontWeight; delete style.opacity }
      else if (code === 3 || code === 23) style.fontStyle = code === 3 ? 'italic' : undefined
      else if (code === 4 || code === 24) style.textDecoration = code === 4 ? 'underline' : undefined
      else if (code === 7 || code === 27) inverse = code === 7
      else if (code === 39) style.color = undefined
      else if (code === 49) style.backgroundColor = undefined
      else if (code === 38 || code === 48) {
        const target = code === 38 ? 'color' : 'backgroundColor'
        const mode = codes[++i]
        if (mode === 5) style[target] = indexedColor(codes[++i])
        if (mode === 2) style[target] = `rgb(${codes[++i]} ${codes[++i]} ${codes[++i]})`
      } else if (code >= 30 && code <= 37) style.color = palette[code - 30]
      else if (code >= 40 && code <= 47) style.backgroundColor = palette[code - 40]
      else if (code >= 90 && code <= 97) style.color = palette[code - 90 + 8]
      else if (code >= 100 && code <= 107) style.backgroundColor = palette[code - 100 + 8]
    }
  }
  append(text.slice(offset))
  return parts
}

const keys: Record<string, string> = {
  ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowLeft: '\x1b[D', ArrowRight: '\x1b[C',
  Enter: '\r', Escape: '\x1b', Backspace: '\x7f', Tab: '\t', Delete: '\x1b[3~', Insert: '\x1b[2~',
  Home: '\x1b[H', End: '\x1b[F', PageUp: '\x1b[5~', PageDown: '\x1b[6~',
}
const controls = { ArrowLeft: '←', ArrowUp: '↑', ArrowDown: '↓', ArrowRight: '→', Enter: 'Enter', Escape: 'Esc' }

export function ExtensionTerminal({ lines, send }: { lines: string[]; send: (reply: ExtensionReply) => void }) {
  const display = useRef<HTMLPreElement>(null)
  const cell = useRef<HTMLSpanElement>(null)
  const size = useRef<{ columns: number; rows: number }>(undefined)
  useLayoutEffect(() => {
    const screen = display.current!
    const observer = new ResizeObserver(() => {
      const { width, height } = cell.current!.getBoundingClientRect()
      const columns = Math.floor(screen.clientWidth / width)
      const rows = Math.floor(screen.clientHeight / height)
      if (size.current && columns === size.current.columns && rows === size.current.rows) return
      size.current = { columns, rows }
      send({ poll: true, columns, rows })
    })
    observer.observe(screen)
    observer.observe(cell.current!)
    return () => observer.disconnect()
  }, [send])

  function write(key: string) {
    send({ key, ...size.current })
  }
  function commit(input: HTMLInputElement) {
    if (input.value) write(input.value)
    input.value = ''
  }
  function type(e: KeyboardEvent) {
    if (e.metaKey || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || (e.shiftKey && e.key === 'Tab')) return
    if (e.ctrlKey && (e.key === 'v' || (e.key === 'c' && window.getSelection()?.toString()))) return
    let key = keys[e.key]
    if (!key && [...e.key].length === 1) {
      key = e.ctrlKey ? String.fromCharCode(e.key.toUpperCase().charCodeAt(0) & 31) : e.key
      if (e.altKey) key = '\x1b' + key
    }
    if (!key) return
    e.preventDefault()
    write(key)
  }
  return <div className="extension-terminal" onPaste={e => {
    e.preventDefault()
    write(e.clipboardData.getData('text/plain'))
  }}>
    <pre ref={display} tabIndex={0} data-initial-focus aria-label="插件屏幕" onKeyDown={type}>
      <span ref={cell} className="extension-cell" aria-hidden="true"/>{terminalText(lines)}
    </pre>
    <input aria-label="插件键盘输入" autoComplete="off" autoCapitalize="off" spellCheck={false}
      placeholder="键盘输入" onKeyDown={type} onCompositionEnd={e => commit(e.currentTarget)}
      onChange={e => { if (!(e.nativeEvent as InputEvent).isComposing) commit(e.currentTarget) }}/>
    <div className="extension-keys">
      {Object.entries(controls).map(([key, label]) => <button type="button" key={key} onClick={() => {
        write(keys[key])
        display.current?.focus({ preventScroll: true })
      }}>{label}</button>)}
    </div>
  </div>
}
