import { useLayoutEffect, useMemo, useReducer, useRef, useState, type Dispatch, type ReactNode } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { BookOpen, Maximize, MessageSquarePlus, Minimize, Network, NotebookText, X } from 'lucide-react'
import type { RunSummary, Task } from '../src/model.ts'
import { attempt, deliveries, runLabel, time } from './work.ts'
import { CodeChanges, Download, Evidence, Formatted, Origin, useReport, type ReportData } from './history.tsx'
import { clip, passage, readArtifact, resultStyle, type Artifact, type Excerpt, type TeamProposal } from './artifact.ts'
import { Feedback } from './Feedback.tsx'
import { ArtifactVisual } from './ArtifactVisual.tsx'
import { Inquiry } from './Overall.tsx'
import { MindMapView } from './MindMapView.tsx'
import { embeddedMap } from './mindmap.ts'
import type { Anchor, Target } from '../src/artifacts/contract.ts'
import { PaneControls, Panes } from './reader/Panes.tsx'
import { primaryAnchor, startSession, transition, type Action, type Pane, type View } from './reader/session.ts'
import { ReaderMap } from './reader/Map.tsx'
import { raster, ReportImage } from './ReportImages.tsx'
import { isStage } from '../src/delivery-facts.ts'
import { Body, type BodyHandle } from './reader/Body.tsx'
import { useArtifact } from './reader/useArtifact.ts'
import { Summary as WorkSummary } from './reader/Summary.tsx'
import { useProject } from './views/ProjectTabs.tsx'
import { ReferencedPassage } from './DeliveryReference.tsx'
import { deliveryOutput } from './delivery-selection.ts'
import './artifact.css'

type Source = { run: RunSummary; data: ReportData }
type Context = {
  task?: Task
  onRead?: (open: boolean, primary?: string) => void
  onInquiry?: (id: number) => void
  onReview?: (run: RunSummary, remaining?: boolean, anchor?: Anchor) => void
  onAccept?: (run: RunSummary, accepted: () => void) => void
}
type Destination = 'top' | 'changes' | 'evidence' | 'body' | 'raw' | number

function Profiles({ proposal, compact }: { proposal: TeamProposal; compact: boolean }) {
  return <div className="art-team">
    {proposal.members.slice(0, compact ? 4 : undefined).map((person, i) =>
      <section key={i} data-target={'person' + i}>
        <h3><span>{String(i + 1).padStart(2, '0')}</span>{compact ? clip(person.name, 48) : person.name}</h3>
        <p>{compact ? clip(person.role, 80) : person.role}</p>
        <p><b>首项任务</b>{compact ? clip(person.firstAssignment, 120) : person.firstAssignment}</p>
        {!compact && <details><summary>工作说明</summary><p>{person.instructions}</p></details>}
      </section>)}
    {compact && proposal.members.length > 4 && <small>另有 {proposal.members.length - 4} 位成员，打开阅览器查看全部分工。</small>}
    <section data-target="coordination"><h3>协作方式</h3><p>{compact ? clip(proposal.coordination) : proposal.coordination}</p></section>
  </div>
}

function Passage({ item, previous, compact }: { item: Excerpt; previous?: Excerpt; compact: boolean }) {
  const { cells, text } = item
  if (!cells) return <span>{passage(text, compact ? 148 : 320)}</span>
  const header = previous?.cells?.columns !== cells.columns || previous.label !== item.label
  const gridTemplateColumns = cells.columns.map(c => `minmax(0,${Math.max(3, c.length)}fr)`).join(' ')
  return <span className="art-cells" style={{ gridTemplateColumns }}>
    {header && cells.columns.map((column, i) => <span className="art-field" key={i}>{column}</span>)}
    {cells.values.map((value, i) => <span key={i} className={resultStyle(value)}>{value}</span>)}
  </span>
}

function Summary({ artifact, text, run, compact, go, files }: {
  files?: string[]
  artifact: Artifact; text: string; run: RunSummary; compact: boolean; go: (where: Destination, trigger: HTMLButtonElement) => void
}) {
  const live = run.status === 'running'
  const tree = useMemo(() => artifact.kind === 'map' ? embeddedMap(text, '思维导图') : undefined, [artifact.kind, text])
  if (!text.trim()) return <p className="delivery-empty">{live ? `${run.executor} 正在调查，尚未发回说明。` : '本次没有返回文字说明。'}</p>
  if (artifact.kind === 'team') return <Profiles proposal={artifact.proposal} compact={compact}/>
  if (artifact.kind === 'visual') return <ArtifactVisual visual={artifact.visual}/>
  if (tree) return compact ? <p className="art-lead">{clip(tree.name)} · {tree.children.length} 个主分支</p> : <MindMapView root={tree} runId={run.id}/>
  if (artifact.kind === 'markdown') {
    if (artifact.short) return <div className="report"><Formatted selectable text={text} runId={live ? undefined : run.id} files={files}/></div>
    if (artifact.excerpts.length) return <div className="art-excerpts report">
      {artifact.excerpts.map((item, i, all) => <button key={item.line} disabled={live} data-context-line={item.line}
        aria-label={item.cells ? `${item.label} · ${item.text} · 原文 L${item.line}` : undefined}
        className={all[i - 1]?.label === item.label ? 'art-follow' : undefined} onClick={e => go(item.line, e.currentTarget)}>
        <span>{item.label}</span><Passage item={item} previous={all[i - 1]} compact={compact}/>
        <small><span>原文 </span>L{item.line}</small>
      </button>)}
    </div>
  }
  return <pre className="art-plain">{clip(text, compact ? 240 : 600)}</pre>
}

function useSource({ data, run }: Source) {
  const text = data.output || (run.status !== 'succeeded' && data.events.findLast(e => e.tool === 'note')?.result) || ''
  const artifact = useMemo(() => readArtifact(text), [text])
  return { text, artifact }
}
function changeTitle(run: RunSummary) {
  if (run.feedback?.response && run.feedback.response.kind !== 'revision') return '沿用原版 · 未改代码'
  return run.access === 'inspect' ? '送审版本' : '代码变更'
}

function Records({ run, data, compact, delivery, onStart }: Source & { compact: boolean; delivery?: boolean; onStart?: () => void }) {
  const live = run.status === 'running'
  return <>
    {data.changes && <div data-target="changes" data-context-section={delivery ? 'code' : undefined} data-context-label={delivery ? '代码变更' : undefined}>
      <CodeChanges runId={run.id} changes={data.changes} compact={compact} title={changeTitle(run)} onStart={onStart}/>
    </div>}
    <div data-target="evidence">
      {!live && run.access === 'develop' && !data.events.some(e => e.tool === 'bash') && <p className="art-note">本次没有命令记录。</p>}
      {(data.events.length > 0 || data.evidence) && <Evidence data={data} live={live}/>}
      <Origin data={data} run={run}/>
    </div>
  </>
}

function OpinionButton({ onClick }: { onClick: () => void }) {
  return <button className="primary" onClick={onClick}><MessageSquarePlus/>提出意见</button>
}

export type InquiryVisit = { id: number; anchor: Anchor; route: readonly string[] }

export function Report({ run, data, asked, task, onReview, onInquiry, onRead, onAccept, reviewActions, onStart, returnTo }: Source & Context & {
  returnTo?: InquiryVisit; asked: boolean; reviewActions?: ReactNode; onStart?: () => void
}) {
  const [start, setStart] = useState<Destination | Anchor>()
  // 信箱轮询会替换信件对象，只有新的导航才重新定位。
  useLayoutEffect(() => {
    if (returnTo) setStart(returnTo.anchor)
  }, [returnTo?.route])
  function open(target: Destination, trigger: HTMLButtonElement) {
    // Touch and Safari don't always focus the button before showModal().
    trigger.focus({ preventScroll: true })
    onRead?.(true)
    setStart(target)
  }
  const { artifact, text } = useSource({ run, data })
  const live = run.status === 'running'
  if (live && run.agentId && run.sessionId) {
    return <section className="delivery art-site"><Records run={run} data={data} compact/></section>
  }
  const title = asked ? '提问时的说明'
    : run.status !== 'succeeded' || run.nextStep || (run.feedback && !run.feedback.response) ? '阶段说明'
    : run.feedback?.response?.kind === 'unchanged' ? '维持原状报告 · 未改代码'
    : run.feedback?.response?.kind === 'report' ? '修订报告'
    : run.assignment ? '调查回报' : run.parentRunId ? '复核意见'
    : run.access === 'develop' ? '开发成果' : run.access === 'inspect' ? '代码复核' : '调查成果'
  return <section className="delivery art-site" ref={deliveryOutput(data.output)} data-context-section={task ? 'delivery' : undefined} data-context-label={task ? '交付正文' : undefined}>
    <div className="art-entry" data-review={!!reviewActions}>
      <h3>{artifact.kind === 'team' ? `团队分工 · ${artifact.proposal.members.length} 人` : title}</h3>
      {!live && <div className="line">
        <button className={onReview ? undefined : 'primary'} onClick={e => open('top', e.currentTarget)}><BookOpen/>打开阅览器</button>
        {onReview && <OpinionButton onClick={() => onReview(run)}/>}
        {reviewActions}
      </div>}
    </div>
    {task && <ReferencedPassage runId={run.id} data={data}/>}
    {data.hasArtifact ? <p>本版已封存作品。<button onClick={e => open('body', e.currentTarget)}>阅读全文</button></p>
      : <Summary artifact={artifact} text={text} run={run} compact go={open} files={data.changes?.files}/>}
    {!data.hasArtifact && artifact.kind === 'markdown' && !artifact.short && data.changes && <div className="report report-pictures">
      {data.changes.files.filter(file => raster.test(file) && text.includes(file))
        .sort((a,b) => text.indexOf(a) - text.indexOf(b))
        .map(file => <ReportImage key={file} file={file} runId={run.id} alt=""/>)}
    </div>}
    {text && !live && <div className="art-links">
      {!data.hasArtifact && artifact.kind === 'markdown' && !artifact.short && <button onClick={e => open('body', e.currentTarget)}>阅读全文</button>}
      <button onClick={e => open('raw', e.currentTarget)}>查看原文</button>
      <Download text={text} name={run.id + '.txt'}>下载原文</Download>
    </div>}
    {task && <Feedback task={task} source={run} onReview={onReview}/>}
    <Records run={run} data={data} compact delivery={!!task} onStart={onStart}/>
    {start !== undefined && <Reader run={run} data={data} title={title} start={start} task={task} onAccept={onAccept} onReview={onReview} onInquiry={onInquiry} close={id => { setStart(undefined); onRead?.(false, id) }}/>}
  </section>
}

function Reader({ run, data, title, start, task, onReview, onInquiry, onAccept, close: finish }: Source & Context & {
  title: string; start: Destination | Anchor; close: (id: string) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [full, expand] = useState(false)
  const [session, dispatch] = useReducer(transition, run.id, startSession)
  const { main, side } = session
  const versions = task ? deliveries(task) : []
  const version = (pane?: Pane) => pane && (task ? versions.find(v => v.id === pane.runId) : run)
  const primary = version(main)
  const anchor = primary && !isStage(primary) ? primaryAnchor(session) : undefined
  const close = () => finish(main.runId)
  const read = (runId: string) => dispatch({ type: 'read', runId })
  // Requests belong to stable slots. Swapping roles must not restart either request.
  const request = (pane?: Pane) => pane?.runId === run.id ? undefined : version(pane)
  const reports = [useReport(request(main.slot === 0 ? main : side)), useReport(request(main.slot === 1 ? main : side))]
  const loaded = (pane: Pane) => pane.runId === run.id ? data : reports[pane.slot].data
  function page(pane: Pane) {
    const source = version(pane), report = loaded(pane)
    const key = `${pane.slot}:${pane.runId}`
    if (!source) return <p key={key} role="alert">找不到所读交付，无法继续阅读或追问。</p>
    if (!report) return <Loading key={key} {...reports[pane.slot]}/>
    return <ReadingPage key={key} task={task} onReview={pane === main ? onReview : undefined} read={read} close={close}
      onAccept={pane === main ? onAccept : undefined}
      run={source} data={report} start={pane.slot === 0 && source.id === run.id && typeof start !== 'object' ? start : 'top'} compare={!!side}
      secondary={pane === side} pane={pane} dispatch={dispatch} linked={side?.runId === main.runId}/>
  }
  useLayoutEffect(() => {
    const node = dialog.current!, y = window.scrollY, route = location.hash
    const focus = document.activeElement
    node.showModal()
    if (typeof start === 'object') dispatch({ type: 'select', slot: 0, anchor: start })
    return () => {
      node.close()
      if (route === location.hash && focus instanceof HTMLElement && focus.isConnected) {
        focus.focus({ preventScroll: true })
        window.scrollTo(0, y)
      }
    }
  }, [])
  const panels = useMemo(() => {
    const slots = main.slot === 0 ? [main, side] : [side, main]
    return slots.map(pane => pane && page(pane))
  }, [main, side, task, run, data, start, onReview, onAccept, finish, reports[0].data, reports[0].error, reports[1].data, reports[1].error])
  return createPortal(<dialog aria-label="成果阅览器" className={'art-reader delivery' + (full ? ' art-full' : '')} ref={dialog}
    onCancel={e => { if (e.target === e.currentTarget) { e.preventDefault(); close() } }}>
    <div className="art-toolbar">
      <strong>{task ? `#${task.id} · 成果阅览` : title}</strong>
      <PaneControls session={session} dispatch={dispatch} task={task} versions={versions}/>
      <button className="quiet" aria-label={full ? '退出全屏' : '全屏阅读'} title={full ? '退出全屏' : '全屏阅读'} onClick={() => expand(!full)}>{full ? <Minimize/> : <Maximize/>}</button>
      <button className="quiet" aria-label="关闭阅览器" onClick={close}><X/></button>
    </div>
    <Panes session={session} dispatch={dispatch}>{panels}</Panes>
    {task && (onInquiry || onReview) && primary && loaded(main) && <div className="art-actions" data-section={anchor?.sectionId}>
      <small>正在阅读 · {attempt(task, primary.id)} · {primary.executor}{anchor && ' · 已选片段'}</small>
      {onInquiry && <Inquiry key={primary.id} run={primary} anchor={anchor} open={id => { close(); onInquiry(id) }}/>}
      {onReview && <OpinionButton onClick={() => onReview(primary, undefined, anchor)}/>}
    </div>}
  </dialog>, document.body)
}

function Loading({ error, reload }: ReturnType<typeof useReport>) {
  return <div className="art-loading">{error ? <p role="alert">报告加载失败。<button onClick={reload}>重新加载</button></p> : '正在读取成果…'}</div>
}

export function ReadingPage({ run, data, task, start, compare, secondary, read, close, onReview, onAccept, pane, dispatch, linked }: Source & Context & {
  start: Destination; compare: boolean; secondary?: boolean; read?: (id: string) => void; close?: () => void
  pane?: Pane; dispatch?: Dispatch<Action>; linked?: boolean
}) {
  const root = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const raw = useRef<HTMLDetailsElement>(null)
  const { view = 'body', target: current, slot = 0 } = pane ?? {}
  const show = (view: View) => dispatch?.({ type: 'view', slot, view })
  const [fullMap, enlarge] = useState(false)
  const positions = useRef({ body: 0, summary: 0, map: 0, project: 0 })
  const applied = useRef<Anchor | undefined>(undefined)
  const tabs = useRef<HTMLDivElement>(null)
  const { artifact, text } = useSource({ run, data })
  const long = artifact.kind === 'markdown' && !artifact.short
  const delivery = !!task && deliveries(task).some(v => v.id === run.id) && !isStage(run)
  const { reading, error, reload, readable, failure, retrySection } = useArtifact(run.id, run.taskId, text, data.hasArtifact, delivery, data.reportDigest)
  const canAccept = task && onAccept && close && delivery && run.workRevision === task.workRevision && !run.rejectedAt
  const failedSection = failure && reading?.sections.find(s => s.id === failure.id)
  const project = useProject(reading, pane, dispatch)
  const suggested = !secondary && task && project.notice?.suggestion && deliveries(task).find(v => v.id === project.notice?.suggestion)
  const body = useRef<BodyHandle>(null)
  const structured = data.hasArtifact || artifact.kind === 'json'
  const label = secondary ? '对照' : '正在阅读'
  const collaborators = task?.reviews.filter(r => r.parentRunId === run.id || (run.resumedFrom && r.parentRunId === run.resumedFrom)) ?? []
  useLayoutEffect(() => { root.current!.scrollTop = positions.current[view] }, [view])
  useLayoutEffect(() => {
    if (!reading || !current || view !== 'body' || applied.current === current) return
    applied.current = current
    body.current?.locate(current)
  }, [reading, current, view])
  function select(anchor: Anchor) {
    if (anchor === applied.current) return
    applied.current = anchor
    dispatch?.({ type: 'select', slot, anchor })
  }
  function locate(target: Target) {
    enlarge(false)
    dispatch?.({ type: 'select', slot, anchor: { ...target, runId: run.id }, reveal: true })
  }
  const navigate = (target: Destination | string) => {
    const entry = typeof target === 'number' && !data.hasArtifact ? reading?.sections.find(s => s.line === target)
      : typeof target === 'string' && target.startsWith('section:') ? reading?.sections.find(s => s.id === target.slice(8)) : undefined
    if (entry) {
      dispatch?.({ type: 'select', slot, anchor: { sectionId: entry.id, runId: run.id }, reveal: view === 'summary' })
      if (view === 'map') tabs.current?.scrollIntoView({ block: 'start' })
      return
    }
    if (view !== 'body' && (target === 'body' || target === 'top' || (typeof target === 'number' && !data.hasArtifact))) {
      flushSync(() => show('body'))
    }
    if (target === 'raw' && raw.current) raw.current.open = true
    const selector = typeof target === 'number' ? `[data-source-line="${target}"]` : `[data-target="${target}"]`
    const scope = typeof target === 'number' && data.hasArtifact ? content.current : root.current
    const element = scope?.querySelector<HTMLElement>(selector)
    if (!element) return
    root.current?.querySelector('[data-located]')?.removeAttribute('data-located')
    if (typeof target === 'number') element.setAttribute('data-located', '')
    element.scrollIntoView({ block: 'start', inline: 'nearest' })
  }
  useLayoutEffect(() => {
    // Wait for the parent dialog to enter the top layer before locating a passage.
    if (start === 'top') return
    const frame = requestAnimationFrame(() => navigate(start))
    return () => cancelAnimationFrame(frame)
  }, [start, reading])
  const links: { title: string; key: string | number; nested?: boolean }[] = [{ title: '完整正文', key: 'body' }]
  if (structured && reading) {
    reading.sections.forEach(s => links.push({ title: s.title, key: 'section:' + s.id, nested: !!s.parentId }))
  }
  if (long && !data.hasArtifact) artifact.headings.forEach(h => links.push({ title: h.title, key: h.line, nested: h.depth > 2 }))
  links.push({ title: '核对资料', key: 'records' }, { title: '提要', key: data.hasArtifact || long ? 'summary' : 'top' })
  if (artifact.kind === 'team') {
    artifact.proposal.members.forEach((p, i) => links.push({ title: p.name, key: 'person' + i }))
    links.push({ title: '协作方式', key: 'coordination' })
  }
  if (run.feedback?.response?.items || task?.runs.some(r => r.feedback && r.sourceRunId === run.id)) links.push({ title: '意见跟进', key: 'feedback' })
  if (data.changes) links.push({ title: changeTitle(run), key: 'changes' })
  links.push({ title: data.events.length || data.evidence ? '核对依据' : '执行环境', key: 'evidence' })
  if (collaborators.length) links.push({ title: '分工与复核', key: 'team' })
  if (long && data.hasArtifact) artifact.headings.forEach(h => links.push({ title: h.title, key: h.line, nested: true }))
  if (text) links.push({ title: '查看原文', key: 'raw' })
  return <div className="art-page" ref={root} role="region" aria-label={label} data-run={run.id}
    onScroll={event => { positions.current[view] = event.currentTarget.scrollTop }}>
    <nav aria-label="阅读目录" className="art-index">
      <strong>目录</strong>
      {links.map(link => <button key={link.key} className={link.nested ? 'art-indent' : ''} onClick={() => navigate(link.key)}>{clip(link.title, 50)}</button>)}
    </nav>
    <div className="art-jump">
      <select aria-label="跳转到章节" value="" onChange={e => navigate(links[Number(e.target.value)].key)}>
        <option value="" disabled>{compare && task ? `${label} · ${attempt(task, run.id)} · 目录` : '目录 · 跳转到章节'}</option>
        {links.map((link, i) => <option key={link.key} value={i}>{clip(link.title, 60)}</option>)}
      </select>
    </div>
    <div className="art-column">
      <div className="art-meta" data-target="top">{compare && label + ' · '}{linked && '同版联动 · '}{task && attempt(task, run.id) + ' · '}{run.executor} · {time(run.startedAt)}
        {task && ` · ${task.acceptedAt && task.acceptedRunId === run.id ? '已验收' : runLabel(task, run)}`}
      </div>
      {reading?.kind === 'snapshot' ? <h2>{reading.title}</h2> : task && !compare && <h2 title={task.goal}>{clip(task.goal, 72)}</h2>}
      {run.revision && <small>代码版本 {run.revision}</small>}
      {canAccept && readable && <button className="art-accept" onClick={() => onAccept(run, close)}>验收主读整份交付</button>}
      {failure && <p role="alert">「{clip(failedSection?.title ?? failure.id, 40)}」读取失败，{canAccept ? '暂不能验收整份交付。' : '可继续阅读其他章节。'}
        <button disabled={failure.retrying} onClick={retrySection}>{failure.retrying ? '正在重试…' : '重试读取此节'}</button>
      </p>}
      <div className="art-views reader-views" ref={tabs} role="group" aria-label="阅读视图">
        <button aria-pressed={view === 'body'} onClick={() => show('body')}><BookOpen/>正文</button>
        <button aria-pressed={view === 'summary'} onClick={() => show('summary')}><NotebookText/>摘要</button>
        <button aria-pressed={view === 'map'} onClick={() => show('map')}><Network/>导图</button>
        {project.tab}
        {view === 'map' && reading && <button onClick={() => enlarge(true)}><Maximize/>全屏导图</button>}
      </div>
      {project.notice && <aside className="reader-view-notice">
        {project.notice.issues?.map((issue, i) => <p key={i}>{issue}</p>)}
        {suggested && task && <button onClick={() => read?.(suggested.id)}>切换到可用交付 · {attempt(task, suggested.id)}</button>}
      </aside>}
      {project.content}
      {reading && view === 'summary' && <WorkSummary reading={reading} onLocate={locate}/>}
      {reading && view === 'map' && <ReaderMap reading={reading} target={current} onLocate={locate}/>}
      {reading ? <Body ref={body} hidden={view !== 'body'} onTarget={select} reading={reading}
        selectable={delivery} selected={pane?.selected} json={reading.kind === 'legacy' && artifact.kind === 'json'}>
        {long ? <div ref={content} className="report"><Formatted text={text} runId={run.id} files={data.changes?.files}/></div>
          : <div className="art-summary" ref={content}>{artifact.kind === 'plain' ? <pre className="art-plain">{text}</pre>
            : <Summary artifact={artifact} text={text} run={run} compact={false} go={navigate} files={data.changes?.files}/>}</div>}
      </Body> : data.hasArtifact ? <div data-target="body">{error ? <p role="alert">{error}<button onClick={reload}>重试读取作品</button></p> : '正在读取作品…'}</div>
        : <p data-target="body">本次没有返回文字说明。</p>}
      <h3 data-target="records" className="art-records">核对资料</h3>
      {(long || data.hasArtifact) && <div className="art-summary" data-target="summary" ref={long ? undefined : content}>
        <small>原报告提要</small>
        <Summary artifact={artifact} text={text} run={run} compact={false} go={navigate} files={data.changes?.files}/>
      </div>}
      {data.hasArtifact && long && <div ref={content} className="report"><Formatted text={text} runId={run.id} files={data.changes?.files}/></div>}
      {text && <div className="art-links">
        {reading && <button onClick={() => enlarge(true)}><Network/>思维导图</button>}
        <button onClick={() => navigate('raw')}>查看原文</button>
        <Download text={text} name={run.id + '.txt'}>下载原文</Download>
      </div>}
      {task && <Feedback task={task} source={run} read={read} close={close} onReview={onReview}/>}
      <Records run={run} data={data} compact={false}/>
      {task && collaborators.length > 0 && <section data-target="team" className="art-team">
        <h3>分工与复核</h3>
        {collaborators.map(r => <section key={r.id}>
          <b>{r.executor}</b> · {r.access === 'develop' ? '开发' : r.assignment ? '调查' : '复核'} · {runLabel(task, r)}
          {r.assignment && <p>{r.assignment}</p>}
        </section>)}
      </section>}
      {text && <details ref={raw} className="art-raw" data-target="raw"><summary>查看原文</summary><pre>{text}</pre></details>}
      {reading && fullMap && <ReaderMap reading={reading} target={current} onLocate={locate} close={() => enlarge(false)}/>}
    </div>
  </div>
}
