import { useEffect, useRef, useState } from 'react'
import { Plus } from 'lucide-react'
import type { ArtifactVersion, VersionRef, openVersion } from '../../src/artifacts/versions.ts'
import type { Desk } from '../../src/model.ts'
import { api } from '../forms.tsx'
import { time } from '../work.ts'
import './library.css'

type OpenVersion = Awaited<ReturnType<typeof openVersion>>
const link = ({ artifactId, versionId }: VersionRef) => `#artifacts/${artifactId}/${versionId}`
const label = (v: ArtifactVersion) => `${v.parentVersionId ? '候选' : '原版'} · ${v.versionId.slice(0, 8)}`

function DocumentEditor({ from, projectId, close }: { from?: OpenVersion; projectId: number | null; close: () => void }) {
  const [saving, setSaving] = useState(false)
  const [error, fail] = useState('')
  const request = useRef<{ key: string; requestId: string }>(undefined)
  const text = from?.draft.sections.flatMap(s => s.blocks.flatMap(b => 'text' in b ? [b.text] : [])).join('\n\n')
  return <form className="document-editor" onSubmit={async event => {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    const input = { title: data.get('title'), text: data.get('text'), projectId,
      parent: from && { artifactId: from.artifactId, versionId: from.versionId } }
    const key = JSON.stringify(input)
    if (request.current?.key !== key) request.current = { key, requestId: crypto.randomUUID() }
    setSaving(true)
    fail('')
    try {
      const saved = await api('/artifacts', { ...input, requestId: request.current.requestId })
      if (form.isConnected) location.hash = link(saved)
    } catch (error) { fail((error as Error).message) } finally { setSaving(false) }
  }}>
    {from && <p>从{label(from)}另存文字。原版与附件保留在来源中。</p>}
    <label>文稿标题<input name="title" required autoFocus disabled={saving} defaultValue={from?.title}/></label>
    <label>文稿正文<textarea name="text" required rows={12} disabled={saving} defaultValue={text}/></label>
    {error && <p role="alert">{error}</p>}
    <div className="line">
      <button className="primary" disabled={saving}>{from ? '保存候选' : '保存文稿'}</button>
      <button type="button" disabled={saving} onClick={close}>取消</button>
    </div>
  </form>
}

export function ArtifactLibrary({ projects, route }: { projects: Desk['projects']; route: string[] }) {
  const [, key, sub] = route
  const scoped = key === 'project'
  const scope = scoped ? sub === 'none' ? null : Number(sub) : undefined
  const project = (id: number | null) => id === null ? '独立作品' : projects.find(p => p.id === id)?.name ?? `项目 #${id}`
  const [versions, list] = useState<ArtifactVersion[]>()
  const [current, open] = useState<OpenVersion>()
  const [editing, edit] = useState(false)
  const [error, fail] = useState('')
  useEffect(() => {
    window.scrollTo(0, 0)
    api('/artifacts').then(list, e => fail(e.message))
    if (key && !scoped) {
      if (!sub) return fail('需要指定作品版本')
      api(`/artifacts/${encodeURIComponent(key)}/versions/${encodeURIComponent(sub)}`).then(open, e => fail(e.message))
    }
  }, [key, scoped, sub])
  const reading = !!key && !scoped
  const items = versions?.filter(v => reading ? v.artifactId === key : scope === undefined || v.projectId === scope)
  const source = current && items?.find(v => v.versionId === current.parentVersionId)
  const download = (path: string) => current?.runId
    ? `./api/runs/${encodeURIComponent(current.runId)}/artifact/${path}?taskId=${current.taskId}&digest=${current.digest}` : undefined
  return <section className="version-library">
    <header>
      <div>
        <div className="line">
          <a href="#home">我的一天</a>
          <a href="#artifacts">全部作品</a>
          {!reading && <a href="#artifacts/project/none">独立作品</a>}
          {scope != null && <a href={`#project/${scope}`}>返回项目</a>}
        </div>
        <h1>{current?.title ?? (reading ? '作品版本' : scope === undefined ? '作品' : project(scope))}</h1>
      </div>
      {!editing && (!reading || current && !current.gaps.length) &&
        <button className="primary" onClick={() => edit(true)}><Plus/>{reading ? '从这版另存' : '新建文稿'}</button>}
    </header>
    {error && <p role="alert">{error}</p>}
    {editing ? <DocumentEditor from={current} projectId={current ? current.projectId : scope ?? null} close={() => edit(false)}/>
      : reading ? <div className="version-spread">
        {current && <article data-artifact-id={current.artifactId} data-version-id={current.versionId}>
          <div className="version-info">
            <b>{label(current)}</b> · {current.author} · {time(current.createdAt)} · {project(current.projectId)}
            {source && <> · 来自 <a href={link(source)}>{label(source)}</a></>}
            {current.runId && <> · <a href={`#desk/${current.taskId}/${encodeURIComponent(current.runId)}`}>原工作记录</a></>}
          </div>
          {current.gaps.map((gap, i) => <p role="alert" key={current.missingAssetIds[i]}>{gap}</p>)}
          {current.runId && <div className="line version-files">
            {!current.gaps.length && <a download href={download('export')}>导出作品</a>}
            {current.draft.assets.map(asset => !current.missingAssetIds.includes(asset.id) &&
              <a key={asset.id} data-asset-id={asset.id} download={asset.caption} href={download('assets/' + encodeURIComponent(asset.id))}>
                下载{asset.relation === 'work' ? '原件' : '附件'} · {asset.caption}
              </a>)}
          </div>}
          {current.draft.sections.map(section => <section key={section.id} data-section={section.id}>
            <h2>{section.title}</h2>
            {section.blocks.map(block => <div key={block.id} data-block={block.id}>{'text' in block ? block.text : block.name}</div>)}
          </section>)}
        </article>}
        <nav aria-label="版本记录"><h2>版本记录</h2>
          {items?.map(v => <a key={v.versionId} href={link(v)} aria-current={v.versionId === sub ? 'page' : undefined}>
            <b>{label(v)}</b><span>{v.title}</span><small>{v.author} · {time(v.createdAt)}</small>
          </a>)}
        </nav>
      </div> : <div className="version-list">
        {items?.length === 0 && <p>还没有作品。可以直接保存文稿，无需新建工作。</p>}
        {Array.from(Map.groupBy(items ?? [], v => v.artifactId), ([id, group]) => {
          const first = group.find(v => !v.parentVersionId) ?? group[0]
          return <div key={id} role="group" aria-label={`${first.title} · ${group.length} 版`}>
            {group.length > 1 && <h2>{first.title} <small>共 {group.length} 版</small></h2>}
            {group.map(v => <a key={v.versionId} href={link(v)}>
              <b>{v.title}</b><span>{label(v)}</span><span>{project(v.projectId)} · {v.author}</span><time>{time(v.createdAt)}</time>
            </a>)}
          </div>
        })}
      </div>}
  </section>
}
