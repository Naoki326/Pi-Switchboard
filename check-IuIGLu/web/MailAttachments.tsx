import { useEffect, useRef, useState } from 'react'
import { Download, FileText, Paperclip, X, ZoomIn, ZoomOut } from 'lucide-react'
import type { Mail } from '../src/mail.ts'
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

function Picture({ name, src, download }: { name: string; src: string; download?: string }) {
  const [open, show] = useState(false)
  const [zoom, enlarge] = useState(false)
  return <>
    <button type="button" className="mail-thumbnail" aria-label={'预览 ' + name} onClick={() => { enlarge(false); show(true) }}>
      <img alt={name} src={src} />
    </button>
    {open && <Modal title="图片预览" close={() => show(false)}>
      <div className="mail-photo">
        <div className="mail-photo-tools">
          <span className="mail-cut" title={name}>{name}</span>
          <button type="button" onClick={() => enlarge(!zoom)}>{zoom ? <ZoomOut/> : <ZoomIn/>}{zoom ? '适应' : '原图'}</button>
          {download && <a download={name} href={download} aria-label="下载原图"><Download/></a>}
        </div>
        <div className="mail-photo-frame" data-zoom={zoom}><img src={src} alt={name}/></div>
      </div>
    </Modal>}
  </>
}

function DraftFile({ file, disabled, remove }: { file: File; disabled: boolean; remove: () => void }) {
  const [url, preview] = useState('')
  useEffect(() => {
    if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) return
    const src = URL.createObjectURL(file)
    preview(src)
    return () => URL.revokeObjectURL(src)
  }, [file])
  return <div className="mail-file">
    {url ? <Picture src={url} name={file.name}/> : <FileText/>}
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
  return mail.attachments?.map(file => {
    const url = `./api/mail/${mail.id}/attachments/${file.id}`
    const download = url + '?download=1'
    return <div key={file.id} className="mail-sent-file">
      {file.mime.startsWith('image/') && <Picture src={url} name={file.name} download={download}/>}
      <a className="mail-file" download={file.name} href={download} aria-label={'下载 ' + file.name}>
        <FileText/><span className="mail-cut" title={file.name}>{file.name}
          <small>{size(file.size)}{file.mime === 'application/octet-stream' && ' · 仅供下载'}</small>
        </span><Download/>
      </a>
    </div>
  })
}
