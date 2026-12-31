import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { validateTree, type ViewNode } from './nodes.ts'
import { usePaneVisibility, useVisibleMedia } from './resources.ts'
import './surface.css'

type Props = {
  tree: unknown
  assetIds: string[]
  assetUrl: (id: string) => string
  onEvent: (e: { type: 'select' | 'input'; key: string; value?: string | number | boolean }, native: Event) => void
}

function ImageView({ src, alt, hidden }: { src: string; alt: string; hidden: boolean }) {
  const { ref, visible } = useVisibleMedia()
  const [failed, setFailed] = useState(false)
  const [zoom, setZoom] = useState(false)
  return <div className="vs-media" ref={ref}>
    {failed ? <div className="vs-row">
      <span role="status">图片不可用 · {alt}</span>
      <button type="button" onClick={() => setFailed(false)}>重试加载图片</button>
    </div> : <button type="button" aria-label={alt} aria-pressed={zoom}
      title={zoom ? '还原' : '放大'} onClick={() => setZoom(!zoom)}>
      {visible && !hidden && <img src={src} alt={alt} onError={() => setFailed(true)} />}
    </button>}
  </div>
}

const pageSize = 100
function Code({ text, startLine = 1, line = startLine, onSelect }: {
  text: string; startLine?: number; line?: number; onSelect: (line: number, native: Event) => void
}) {
  const lines = useMemo(() => text.split(/\r\n?|\n/), [text])
  const [offset, setOffset] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    setOffset(Math.floor((line - startLine) / pageSize) * pageSize)
  }, [line, startLine, text])
  useLayoutEffect(() => {
    const el = box.current!
    const target = el.querySelector<HTMLElement>('[aria-current]')
    el.scrollTop = target ? target.offsetTop - el.clientHeight / 2 : 0
    el.scrollLeft = 0
  }, [line, offset, text, startLine])
  return <div>
    {lines.length > pageSize && <div className="vs-row">
      <button type="button" disabled={!offset} onClick={() => setOffset(offset - pageSize)}>上一页</button>
      <span>{startLine + offset} 至 {startLine + Math.min(offset + pageSize, lines.length) - 1} 行</span>
      <button type="button" disabled={offset + pageSize >= lines.length} onClick={() => setOffset(offset + pageSize)}>下一页</button>
    </div>}
    <div className="vs-code" ref={box} tabIndex={0}>
      {lines.slice(offset, offset + pageSize).map((source, index) => {
        const number = startLine + offset + index
        return <div key={number} aria-current={line === number || undefined}>
          <button type="button" aria-label={`第 ${number} 行`} onClick={e => onSelect(number, e.nativeEvent)}>{number}</button>
          <code>{source}</code>
        </div>
      })}
    </div>
  </div>
}

export function Surface({ tree, assetIds, assetUrl, onEvent }: Props) {
  const { ref, hidden } = usePaneVisibility()
  function render(node: ViewNode): ReactNode {
    const { key, kind } = node
    switch (kind) {
      case 'stack': case 'row': case 'grid':
        return <div key={key} className={`vs-${kind}`}>{node.children.map(render)}</div>
      case 'list': return <ul key={key}>{node.children.map(child => <li key={child.key}>{render(child)}</li>)}</ul>
      case 'text': return <div key={key} className="vs-text">{node.text}</div>
      case 'button': return <button key={key} type="button" aria-pressed={node.selected}
        onClick={e => onEvent({ type: 'select', key }, e.nativeEvent)}>{node.label}</button>
      case 'range': return <label key={key}>{node.label} · {node.value}
        <input type="range" min={node.min} max={node.max} value={node.value}
          onChange={e => onEvent({ type: 'input', key, value: e.currentTarget.valueAsNumber }, e.nativeEvent)} />
      </label>
      case 'image': {
        const src = assetUrl(node.assetId)
        return <div key={key}><ImageView key={src} src={src} alt={node.alt} hidden={hidden} /></div>
      }
      case 'code': return <Code key={key} text={node.text} startLine={node.startLine} line={node.line}
        onSelect={(value, native) => onEvent({ type: 'select', key, value }, native)} />
      case 'table': return <div key={key} className="vs-table" tabIndex={0}><table>
        <thead><tr>{node.columns.map((title, i) => <th key={i}>{title}</th>)}</tr></thead>
        <tbody>{node.rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody>
      </table></div>
    }
  }
  return <div className="view-surface" ref={ref}>{render(validateTree(tree, assetIds))}</div>
}
