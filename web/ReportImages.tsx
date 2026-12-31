import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Maximize2, X } from 'lucide-react'
import type { Element, ElementContent, Root } from 'hast'
import './report-images.css'

export const raster = /\.(png|jpe?g|webp|gif)$/i

// Markdown destinations may be percent encoded, while Git records literal names.
function attachment(path: string, files: Set<string>) {
  const name = path.replace(/^\.\//, '')
  if (files.has(name)) return name
  try {
    const decoded = decodeURIComponent(name)
    if (files.has(decoded)) return decoded
  } catch { /* Invalid URI: keep the original text. */ }
}

// Older reports use ordinary links, inline code in tables and standalone file
// names. Convert only exact delivery references, never examples in code blocks.
export function reportPictures(paths: string[] = []) {
  const files = new Set(paths.filter(p => raster.test(p)))
  const picture = (src: string, alt = ''): Element => ({ type: 'element', tagName: 'img', properties: { src, alt }, children: [] })
  function visit(node: ElementContent): ElementContent[] {
    if (node.type === 'text') {
      const parts = node.value.split(/((?:^|(?<=[\s，、：（(]))(?:\.\/)?[^\s:：，、（）()<>]+?\.(?:png|jpe?g|webp|gif)(?=$|[\s。，、；）),]))/gi)
      return parts.map((value, i) => i % 2 && attachment(value, files) ? picture(value) : { type: 'text', value })
    }
    if (node.type !== 'element' || node.tagName === 'pre') return [node]
    if (node.tagName === 'code' || node.tagName === 'a') {
      const text = node.children.length === 1 && node.children[0].type === 'text' ? node.children[0].value : ''
      const path = node.tagName === 'code' ? text : String(node.properties.href ?? '')
      if (attachment(path, files)) return [picture(path, text === path ? '' : text)]
      return [node]
    }
    node.children = node.children.flatMap(visit)
    return [node]
  }
  return {
    plugin: () => (tree: Root) => {
      if (files.size) for (const node of tree.children) {
        if (node.type === 'element') visit(node)
      }
    },
    file: (src: string) => attachment(src, files),
  }
}

export function ReportImage({ runId, file, alt }: { runId: string; file: string; alt: string }) {
  const url = `./api/runs/${encodeURIComponent(runId)}/image?path=${encodeURIComponent(file)}`
  return <ReaderImage url={url} label={alt || file.split('/').at(-1)!} file={file}/>
}

export function ReaderImage({ url, label, file = label }: { url: string; label: string; file?: string }) {
  const [failed, fail] = useState(false)
  const [open, show] = useState(false)
  if (failed) return <span>{label}（图片不可用：{file}）<button onClick={() => fail(false)}>重试图片</button></span>
  return <>
    <button className="report-thumb" type="button" aria-label={'放大图片：' + label} onClick={() => show(true)}>
      <img src={url} alt={label} loading="lazy" decoding="async" onError={() => fail(true)}/>
      <span>{label} <Maximize2 size={15}/></span>
    </button>
    {open && <FullImage url={url} label={label} close={() => show(false)}/>}
  </>
}

function FullImage({ url, label, close }: { url: string; label: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [zoom, toggle] = useState(false)
  useEffect(() => { dialog.current?.showModal() }, [])
  return createPortal(<dialog className="report-zoom" ref={dialog} aria-label={'查看图片：' + label} onClose={close}>
    <header><strong>{label}</strong><button onClick={() => dialog.current?.close()} aria-label="关闭图片"><X/></button></header>
    <div><img src={url} alt={label} data-original={zoom} onClick={() => toggle(!zoom)}/></div>
  </dialog>, document.body)
}
