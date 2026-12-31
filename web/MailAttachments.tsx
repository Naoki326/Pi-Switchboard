import { useEffect, useRef, useState } from 'react'
import { Download, FileText, Paperclip, X, ZoomIn, ZoomOut } from 'lucide-react'
import type { Mail } from '../src/mail.ts'
import type { Attachment } from '../src/mail-attachments.ts'
import { api, Modal } from './forms.tsx'
import './mail-attachments.css'

export const subject = (m: Mail) => m.question || m.attachments?.map(f => f.name).join('、') || '附件'
const size = (n: number) => n < 1024 ? n + ' B' : n < 1024 ** 2 ? Math.ceil(n / 1024) + ' KB' : (n / 1024 ** 2).toFixed(1) + ' MB'

export async function sendMail(message: object, files?: File[]): Promise<Mail> {
  if (!files?.length) return api('/mail', message)
  const body = new FormData()
  body.append('message', JSON.stringify(message))
  for (const file of files) body.append('file', file)
  const response = await fetch('./api/mail', { method: 'POST', body })
  if (response.status === 413) throw Error('消息和附件合计超过入口的 100 MB 限制，请分开发送。')
  if (!response.ok) throw Error(await response.text())
  return response.json()
}

export function AttachButton({ disabled, add }: { disabled: boolean; add: (files: FileList) => void }) {
  const input = useRef<HTMLInputElement>(null)
  return <>
    <input hidden type="file" multiple ref={input} aria-label="选择附件" disabled={disabled}
      onChange={e => { if (e.target.files) add(e.target.files); e.target.value = '' }} />
    <button type="button" className="mail-attach" aria-label="添加附件" title="选择文件，也可粘贴截图或拖入文件"
      disabled={disabled} onClick={() => input.current?.click()}><Paperclip />附件</button>
  </>
}

const raster = /^image\/(png|jpeg|webp|gif)$/

function FileContent({ url, file }: { url: string; file: Attachment }) {
  const [content, setContent] = useState<string>()
  const [failed, setFailed] = useState(false)
  const text = file.mime === 'text/plain'
  const limit = Math.min(file.size, text ? 64 * 1024 : 512)
  useEffect(() => {
    const controller = new AbortController()
    async function read() {
      const response = await fetch(url, { signal: controller.signal })
      if (!response.ok || !response.body) throw Error('附件不可用')
      const reader = response.body.getReader()
      const bytes = new Uint8Array(limit)
      let offset = 0
      while (offset < limit) {
        const { done, value } = await reader.read()
        if (done) break
        const part = value.subarray(0, limit - offset)
        bytes.set(part, offset)
        offset += part.length
      }
      await reader.cancel()
      const data = bytes.subarray(0, offset)
      setContent(text ? new TextDecoder().decode(data, { stream: file.size > limit })
        : Array.from(data, byte => byte.toString(16).padStart(2, '0')).join(' '))
    }
    void read().catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [url, text, limit, file.size])
  if (failed) return <div role="alert">无法预览，请下载原文件。</div>
  if (content === undefined) return <span role="status">读取中…</span>
  return <>
    <small>{text ? '纯文本' : '二进制 · 十六进制'}{file.size > limit && ` · 仅显示前 ${size(limit)}`}</small>
    <pre>{content || '空文件'}</pre>
  </>
}

function Preview({ name, src, file }: { name: string; src: string; file?: Attachment }) {
  const [open, show] = useState(false)
  const [zoom, enlarge] = useState(false)
  const image = !file || raster.test(file.mime)
  const download = src + '?download=1'
  return <>
    <button type="button" className={file ? 'mail-file-preview' : 'mail-thumbnail'} aria-label={'预览 ' + name}
      onClick={() => { enlarge(false); show(true) }}>
      {image ? <img alt={name} src={src} /> : <FileText/>}
      {file && <span>{name}<small>{size(file.size)} · {image ? '图片' : file.mime === 'text/plain' ? '文本' : '二进制'}预览</small></span>}
    </button>
    {open && <Modal title={image ? '图片预览' : '附件预览'} close={() => show(false)}>
      <div className="mail-photo">
        <div className="mail-photo-tools">
          <strong>{name}</strong>
          {image && <button type="button" aria-label={zoom ? '适应' : '原图'} onClick={() => enlarge(!zoom)}>
            {zoom ? <ZoomOut/> : <ZoomIn/>}{zoom ? '适应窗口' : '原图 1:1'}
          </button>}
          {file && <a download={name} href={download} aria-label={image ? '下载原图' : '下载附件'}><Download/>下载附件</a>}
        </div>
        <div className="mail-photo-frame" data-zoom={zoom}>
          {image ? <img src={src} alt={name}/> : <FileContent file={file} url={download}/>}
        </div>
      </div>
    </Modal>}
  </>
}

function DraftFile({ file, disabled, remove }: { file: File; disabled: boolean; remove: () => void }) {
  const [url, preview] = useState('')
  useEffect(() => {
    if (!raster.test(file.type)) { preview(''); return }
    const src = URL.createObjectURL(file)
    preview(src)
    return () => URL.revokeObjectURL(src)
  }, [file])
  return <div className="mail-file">
    {url ? <Preview src={url} name={file.name}/> : <FileText/>}
    <span className="mail-cut" title={file.name}>{file.name}<small>{size(file.size)}</small></span>
    <button type="button" aria-label={'移除 ' + file.name} disabled={disabled} onClick={remove}><X/></button>
  </div>
}

export function DraftFiles({ files, disabled, change }: { files: File[]; disabled: boolean; change: (files: File[]) => void }) {
  const tray = useRef<HTMLDivElement>(null)
  useEffect(() => { if (tray.current) tray.current.scrollLeft = tray.current.scrollWidth }, [files.length])
  return <div className="mail-files" aria-label="待发送附件" ref={tray}>
    {files.map((file, i) => <DraftFile key={i + ':' + file.name + ':' + file.lastModified} file={file} disabled={disabled}
      remove={() => change(files.filter((_, index) => i !== index))}/>)}
  </div>
}

export function SentFiles({ mail }: { mail: Mail }) {
  if (!mail.attachments?.length) return null
  return <div className="mail-sent-files">
    {mail.attachments.map(file => {
      const url = `./api/mail/${mail.id}/attachments/${file.id}`
      return <div key={file.id} className="mail-sent-file">
        <Preview name={file.name} src={url} file={file}/>
        <a download={file.name} href={url + '?download=1'} aria-label={'下载 ' + file.name}><Download/></a>
      </div>
    })}
  </div>
}
