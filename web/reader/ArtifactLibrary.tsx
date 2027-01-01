import { Fragment, useEffect, useRef, useState } from 'react'
import type { Mail, MailContext } from '../../src/mail.ts'
import { DocumentChoices } from '../References.tsx'
import { Plus } from 'lucide-react'
import type { ArtifactVersion, VersionRef, openVersion } from '../../src/artifacts/versions.ts'
import type { Desk } from '../../src/model.ts'
import { api } from '../forms.tsx'
import { time } from '../work.ts'
import './library.css'

type OpenVersion = Awaited<ReturnType<typeof openVersion>>
const link = ({ artifactId, versionId }: VersionRef) => `#artifacts/${artifactId}/${versionId}`
function label(v: ArtifactVersion) {
  const kind = v.parentVersionId ? '候选' : v.kind === 'legacy' ? '报告' : v.kind === 'snapshot' ? '作品快照' : '原版'
  return `${kind} · ${v.versionId.slice(0, 8)}`
}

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

export function ArtifactLibrary({ desk, route, add, mail, returnToChat }: {
  desk: Pick<Desk, 'projects' | 'tasks'>; route: string[]; add: (context: MailContext) => void; mail?: Mail[]; returnToChat?: () => void
}) {
  const { projects, tasks } = desk
  const [, key, sub, side, mailId, index] = route
  const letter = side && mail?.find(m => m.id === Number(mailId))
  const target = letter && (side === 'reply' ? letter.citations : letter.context?.references)?.[Number(index)]
  const ref = target && target.kind === 'document' && target.artifactId === key && target.versionId === sub ? target : undefined
  const [sorted, sort] = useState<'oldest' | 'newest'>()
  const order = sorted ?? ref?.order ?? 'newest'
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
  const task = current?.runId ? tasks.find(t => t.id === current.taskId) : undefined
  const submission = task?.runs.find(r => r.id === current?.runId)?.submission
  const originalId = submission?.versions.originalRunId
  const original = originalId && task?.runs.find(r => r.id === originalId)?.submission?.versions.document
  const intro = current?.kind === 'legacy' ? current.draft.sections[0] : undefined
  const reportBody = intro?.blocks[0]?.kind === 'markdown' || intro?.blocks[0]?.kind === 'text' ? intro : undefined
  const block = ref && current?.draft.sections.find(s => s.id === ref.sectionId)?.blocks.find(b => b.id === ref.blockId)
  const matched = block && 'text' in block && ref && block.text.startsWith(ref.excerpt, ref.start)
  useEffect(() => {
    if (matched) document.querySelector('.version-spread mark')?.scrollIntoView({ block: 'center' })
  }, [matched])
  const download = (path: string) => current?.runId
    ? `./api/runs/${encodeURIComponent(current.runId)}/artifact/${path}?taskId=${current.taskId}&digest=${current.digest}` : undefined
  return <section className="version-library">
    <header>
      <div className="flex">
        <div className="line">
          {returnToChat ? <button className="chat-return" aria-label="回到原话题" onClick={returnToChat}>← 回到原话题</button> : <a href="#home">我的一天</a>}
          <a href="#artifacts">全部作品</a>
          {!reading && <a href="#artifacts/project/none">独立作品</a>}
          {scope != null && <a href={`#project/${scope}`}>返回项目</a>}
          {!editing && current && !current.gaps.length &&
            <button className="end" onClick={() => edit(true)}><Plus/>从这版另存</button>}
        </div>
        <h1>{current?.title ?? (reading ? '作品版本' : scope === undefined ? '作品' : project(scope))}</h1>
      </div>
      {!editing && !reading && <button className="primary" onClick={() => edit(true)}><Plus/>新建文稿</button>}
    </header>
    {error && <p role="alert">{error}</p>}
    {side && mail && !ref && <p role="alert">这份引用与当前版本没有可核对的对应位置。</p>}
    {ref && (error || current && !matched) && <div role="alert">
      {error || current?.gaps.length ? '原件不可用' : '此版找不到对应位置'}，仅显示保存的片段：<blockquote>{ref.excerpt}</blockquote>
    </div>}
    {editing ? <DocumentEditor from={current} projectId={current ? current.projectId : scope ?? null} close={() => edit(false)}/>
      : reading ? <div className="version-spread">
        {current && <article data-artifact-id={current.artifactId} data-version-id={current.versionId} data-order={order}>
          <div className="version-info">
            <b>{submission?.kind === 'formal' && '正式交付 · '}{label(current)}</b> · {current.author} · {time(current.createdAt)} · {project(current.projectId)}
            {source && <> · 来自 <a href={link(source)}>{label(source)}</a></>}
            {current.runId && <> · <a href={`#desk/${current.taskId}/${encodeURIComponent(current.runId)}`}>原工作记录</a></>}
          </div>
          {current.gaps.map((gap, i) => <p role="alert" key={current.missingAssetIds[i]}>{gap}</p>)}
          {current.runId && <div className="line version-files">
            {original && <a href={link(original)}>回应原件 · 文稿 {original.versionId.slice(0, 8)} ↗</a>}
            {!current.gaps.length && <a download href={download('export')}>导出作品</a>}
            {current.draft.assets.map(asset => !current.missingAssetIds.includes(asset.id) &&
              <a key={asset.id} data-asset-id={asset.id} download={asset.caption} href={download('assets/' + encodeURIComponent(asset.id))}>
                下载{asset.relation === 'work' ? '原件' : '附件'} · {asset.caption}
              </a>)}
          </div>}
          {current.draft.sections.map(section => <section key={section.id} data-section={section.id}>
            {section !== reportBody && <h2>{section.title}</h2>}
            {section.blocks.map(b => <Fragment key={b.id}>
              {'text' in b && <DocumentChoices add={add} text={b.text} block={{ kind: 'document',
                artifactId: current.artifactId, versionId: current.versionId, sectionId: section.id, blockId: b.id, order }}/>}
              <div data-block={b.id} data-readable={'text' in b ? '' : undefined}>
                {!('text' in b) ? b.name : matched && block === b && ref ? <>{b.text.slice(0, ref.start)}<mark>{ref.excerpt}</mark>{b.text.slice(ref.start + ref.excerpt.length)}</> : b.text}
              </div>
            </Fragment>)}
          </section>)}
        </article>}
        <nav aria-label="版本记录"><h2>版本记录</h2>
          <select aria-label="版本顺序" value={order} onChange={e => sort(e.target.value === 'oldest' ? 'oldest' : 'newest')}>
            <option value="newest">新版本在前</option><option value="oldest">旧版本在前</option>
          </select>
          {(order === 'oldest' ? items?.toReversed() : items)?.map(v => <a key={v.versionId} href={link(v)} aria-current={v.versionId === sub ? 'page' : undefined}>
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
