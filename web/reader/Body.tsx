import { memo, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import type { Anchor, Asset, Block, Section } from '../../src/artifacts/contract.ts'
import { EmbeddedVisual } from '../ArtifactVisual.tsx'
import { Formatted } from '../history.tsx'
import { ReaderImage } from '../ReportImages.tsx'
import type { Reading } from './useArtifact.ts'

export type BodyHandle = { locate: (anchor: Anchor) => void }
const relation = { work: '作品', attachment: '本版附件', reference: '参考', evidence: '核对依据' }

function Resource({ reading, asset, name }: { reading: Reading; asset: Asset; name?: string }) {
  const url = reading.assetUrl(asset.id)
  return <div className="art-resource">
    {name && asset.mediaType === 'image/png' && <div className="report"><ReaderImage url={url} label={name}/></div>}
    <small>{relation[asset.relation]} · {asset.caption} · {asset.byteLength} B</small>{' '}
    <a href={url} download={name || asset.id}>下载 {name || asset.id}</a>
  </div>
}

const LocatedText = memo(function LocatedText({ text, line }: { text: string; line: number }) {
  const breaks = /\r\n?|\n/g
  for (let i = 1; i < line; i++) {
    if (!breaks.test(text)) return text
  }
  const start = breaks.lastIndex
  const end = breaks.exec(text)?.index ?? text.length
  if (line === 1 && end === text.length) return text
  return <>{text.slice(0, start)}<span data-source-line={line}>{text.slice(start, end)}</span>{text.slice(end)}</>
})

function Material({ block, reading, range }: { block: Block; reading: Reading; range?: Anchor['range'] }) {
  if (!('text' in block)) {
    const asset = reading.assets.find(item => item.id === block.assetId)
    return asset ? <Resource reading={reading} asset={asset} name={block.name}/> : <span>此版缺少资源：{block.name}</span>
  }
  if (block.kind === 'markdown' || block.kind === 'table') return <div className="report"><Formatted text={block.text} runId={reading.runId}/></div>
  if (block.kind === 'diagram') return <EmbeddedVisual text={block.text}/>
  if (block.kind === 'code') return <pre><code>{block.text.split(/\r\n?|\n/).map((line, i, lines) =>
    <span key={i} data-source-line={i + 1}>{line}{i < lines.length - 1 && '\n'}</span>)}</code></pre>
  return <p className="art-text">{range?.kind === 'text'
    ? <LocatedText text={block.text} line={range.startLine}/> : block.text}</p>
}

type Selection = { selectable: boolean; selected?: Anchor }

function Part({ reading, index, target, locate, selectable, selected }: Selection & {
  reading: Reading; index: number; target?: Anchor; locate: (anchor: Anchor) => void
}) {
  const entry = reading.sections[index]
  const [loaded, set] = useState<Section>()
  const section = loaded ?? reading.recovered?.get(entry.id)
  const [retry, reload] = useState(0)
  const [failed, fail] = useState(false)
  const root = useRef<HTMLElement>(null)
  useEffect(() => {
    let active = true
    reading.readSection(entry.id).then(value => { if (active) set(value) }, () => { if (active) fail(true) })
    return () => { active = false }
  }, [reading, entry.id, retry])
  useLayoutEffect(() => {
    if (!target || (!section && !failed)) return
    const article = root.current!
    const block = target.blockId && Array.from(article.querySelectorAll<HTMLElement>('[data-block]')).find(el => el.dataset.block === target.blockId)
    const range = target.range
    const line = block && range && range.kind !== 'asset' && block.querySelector(`[data-source-line="${range.startLine}"]`)
    const element = line || block || article
    element.setAttribute('data-located', '')
    element.scrollIntoView({ block: 'start', inline: 'nearest' })
    return () => element.removeAttribute('data-located')
  }, [target, section, failed])
  const source = entry.source
  return <article ref={root} data-section={entry.id} data-child={!!entry.parentId} aria-current={!!target}>
    <h3><span>{String(index + 1).padStart(2, '0')}</span>{entry.title}</h3>
    {source && <small>来源 · {source.id} · L{source.startLine}–{source.endLine} · SHA-256 {source.digest}</small>}
    {entry.line && <small>{entry.path ?? '原报告'} · L{entry.line}</small>}
    {section ? section.blocks.map(block => <div key={block.id} data-block={block.id}>
      <Material block={block} reading={reading} range={target?.blockId === block.id ? target.range : undefined}/>
      {selectable && <button aria-pressed={selected?.sectionId === entry.id && selected.blockId === block.id}
        onClick={() => locate({ runId: reading.runId, sectionId: entry.id, blockId: block.id })}>选中此段</button>}
    </div>)
      : failed ? <div role="alert">区块读取失败。<button onClick={() => { fail(false); reload(n => n + 1) }}>重试区块</button></div> : '正在读取区块…'}
  </article>
}

export function Body({ reading, ref, children, json = false, hidden, onTarget, selectable, selected }: Selection & {
  hidden?: boolean; onTarget?: (target: Anchor) => void
  reading: Reading; ref: Ref<BodyHandle>; children?: ReactNode; json?: boolean
}) {
  const root = useRef<HTMLDivElement>(null)
  const [target, select] = useState<Anchor>()
  const [missing, warn] = useState(false)
  const [query, change] = useState('')
  const [status, message] = useState('')
  const search = useRef(0)
  const next = useRef(0)
  const entries = reading.sections
  const index = entries.findIndex(item => item.id === target?.sectionId)
  const size = json ? 32 : 8
  const offset = Math.floor(Math.max(0, index) / size) * size
  const paged = json || reading.kind === 'snapshot'
  function locate(anchor: Anchor) {
    search.current++
    const valid = anchor.runId === reading.runId && entries.some(item => item.id === anchor.sectionId)
    warn(!valid)
    if (valid) { select({ ...anchor }); onTarget?.(anchor) }
    else root.current?.scrollIntoView({ block: 'start' })
  }
  useImperativeHandle(ref, () => ({ locate }))
  useEffect(() => () => { search.current++ }, [])
  useLayoutEffect(() => {
    if (paged || !target) return
    const start = entries[index]?.line ?? 1
    const range = target.range
    const number = start + (range && range.kind !== 'asset' ? range.startLine - 1 : 0)
    const body = root.current!
    const match = body.querySelector(`[data-source-line="${number}"]`) ?? body.querySelector(`[data-source-line="${start}"]`) ?? body
    match.setAttribute('data-located', '')
    match.scrollIntoView({ block: 'start' })
    return () => match.removeAttribute('data-located')
  }, [target, index, entries, paged])
  async function find() {
    const needle = query.trim().toLowerCase()
    if (!needle) return
    const token = ++search.current
    message('正在搜索…')
    let incomplete = false
    for (let i = 0; i < entries.length; i++) {
      const pos = (next.current + i) % entries.length
      const entry = entries[pos]
      const section = await reading.readSection(entry.id).catch(() => undefined)
      if (search.current !== token) return
      if (!section) { incomplete = true; continue }
      const block = section.blocks.find(b => ('text' in b ? b.text : b.name).toLowerCase().includes(needle))
      if (!block && !entry.title.toLowerCase().includes(needle)) continue
      const anchor = { runId: reading.runId, sectionId: entry.id }
      if (block && 'text' in block) {
        const line = block.text.split(/\r\n?|\n/).findIndex(s => s.toLowerCase().includes(needle)) + 1
        locate({ ...anchor, blockId: block.id, range: { kind: block.kind === 'code' ? 'code' : 'text', startLine: line, endLine: line } })
      } else locate(block ? { ...anchor, blockId: block.id } : anchor)
      next.current = pos + 1
      message(`第 ${pos + 1} 节 · ${entry.title}`)
      return
    }
    message(incomplete ? '部分区块读取失败，请重试。' : '未找到匹配内容。')
  }
  return <div className="art-body" data-target="body" ref={root} hidden={hidden}>
    <form className="art-search" role="search" onSubmit={e => { e.preventDefault(); void find() }}>
      <input type="search" aria-label="搜索正文" placeholder="搜索正文" value={query} onChange={e => {
        search.current++; next.current = 0; message(''); change(e.target.value)
      }}/><button disabled={!query.trim()}>查找下一节</button>
      {reading.exportUrl && <a href={reading.exportUrl} download>导出作品</a>}
    </form>
    <small role="status">{missing ? '本版无对应片段，请从目录选择。' : status}</small>
    {paged ? <div className={json ? 'art-fields' : 'art-sections'}>
      {entries.slice(offset, offset + size).map((item, i) => <Part key={item.id} locate={locate} reading={reading} index={offset + i}
        selectable={selectable} selected={selected} target={target?.sectionId === item.id ? target : undefined}/>)}
      {entries.length > size && <div className="art-pager">
        <button disabled={!offset} onClick={() => locate({ runId: reading.runId, sectionId: entries[offset - size].id })}>上一页</button>
        {offset + 1}–{Math.min(entries.length, offset + size)} / {entries.length}
        <button disabled={offset + size >= entries.length} onClick={() => locate({ runId: reading.runId, sectionId: entries[offset + size].id })}>下一页</button>
      </div>}
    </div> : children}
    {!!reading.assets.length && <details><summary>全部资源 · {reading.assets.length}</summary>
      {reading.assets.map(asset => <Resource key={asset.id} reading={reading} asset={asset}/>)}</details>}
  </div>
}
