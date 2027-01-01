import { Execution, executionError } from './Execution.tsx'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Archive,
  ArchiveRestore,
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCheck,
  ChevronDown,
  CircleHelp,
  CornerDownRight,
  FileText,
  FolderInput,
  Mail,
  MessageSquare,
  Rocket,
  Send,
  Square,
} from 'lucide-react'
import type { BoardEntry, CandidatePreview, Desk, RunSummary, Task } from '../src/model.ts'
import { isReleaseCommand } from '../src/release-command.ts'
import { queued, slotProgress, supervisionProgress } from '../src/progress.ts'
import { api, Assignment, CodeOrigin, FastButton, type Editor, initialAssignment, Modal, ResourcePicker, resourceChoice } from './forms.tsx'
import { ExtensionCommands } from './ExtensionCommands.tsx'
import { MethodPicker, useMethods } from './Methods.tsx'
import { GitOptions, GitStatus, releaseBlock, ReleaseNotice, ReleaseStatus, type Receipt } from './release.tsx'
import { Formatted, useReport } from './history.tsx'
import { Completion } from './Completion.tsx'
import { AcceptanceHistory, AfterAcceptance, type AfterAction } from './AfterAcceptance.tsx'
import { CancelTask } from './CancelTask.tsx'
import { ReviewOpinion } from './ReviewOpinion.tsx'
import { Report, type InquiryVisit } from './Artifact.tsx'
import { FeedbackContinuation } from './FeedbackContinuation.tsx'
import { TaskInquiries, type Chat } from './mail.tsx'
import { postLabel } from './MailContext.tsx'
import type { Mail as Letter } from '../src/mail.ts'
import { Responsibility } from './responsibility.tsx'
import { Dependencies } from './Dependencies.tsx'
import { TaskFamily } from './TaskFamily.tsx'
import { StationArtifact, StationExecution } from './InternalExecutions.tsx'
import { executionRoot, internalProgress } from './internal.ts'
import { WorkPlan } from './WorkPlan.tsx'
import { RunChecks } from './RequirementChecks.tsx'
import { requirementVersions } from '../src/requirement-checks.ts'
import { DeliveryBasis, Inquiry } from './Overall.tsx'
import { DeliveryFacts } from './DeliveryFacts.tsx'
import { isStage } from '../src/delivery-facts.ts'
import { Avatar } from './avatar.tsx'
import {
  acceptanceRequested,
  activeRuns,
  advanceFrom,
  reopened,
  attempt,
  runLabel,
  type Change,
  changes,
  deliveries,
  historyPreviewSize,
  investmentNote,
  mailLabel,
  pendingSelections,
  queueReason,
  questionFor,
  summarize,
  taskLink,
  time,
  mayResume,
  waiting,
} from './work.ts'
import './board.css'

type Context = { desk: Desk; refresh: () => Promise<void> }
type Work = Context & { task: Task }
type PostTarget = { postId?: string }
type Intent = { action: 'accept'; run: RunSummary; accepted?: () => void }
  | { action: 'more' | 'retry' | 'release'; run: RunSummary } | { action: 'start' } | { action: 'advance'; transferId: number; agentId: number }
const drafts = new Map<string, string>()
function useDraft(key: string) {
  const [value, set] = useState(() => drafts.get(key) ?? '')
  return [
    value,
    (text: string) => {
      set(text)
      if (text) drafts.set(key, text)
      else drafts.delete(key)
    },
  ] as const
}

export function Board({
  desk,
  task,
  runId,
  refresh,
  edit,
  letters,
  openChat,
  rememberReading,
  returnTo,
  postTarget,
}: Work & {
  returnTo?: InquiryVisit
  rememberReading?: (id: string) => void
  runId?: string
  postTarget?: PostTarget
  edit: (v: Editor) => void
  letters: Letter[]
  openChat: (chat: Chat) => void
}) {
  const [intent, show] = useState<Intent>()
  const [after, selectAfter] = useState<AfterAction>()
  const [receipts, record] = useState<Record<string, Receipt>>({})
  const [selection, selectRelease] = useState<{ runId: string; id: string }>()
  const [review, evaluateRun] = useState<{ run: RunSummary; remaining?: boolean; anchor?: import('../src/artifacts/contract.ts').Anchor }>()
  const [moving, move] = useState(false)
  const [materials, showMaterials] = useState(false)
  const blackboard = useRef<HTMLElement>(null)
  const results = useRef<HTMLElement>(null)
  useEffect(() => { results.current?.scrollTo(0, 0) }, [runId])
  const [error, fail] = useState('')
  const [busy, setBusy] = useState(false)
  const project = desk.projects.find((p) => p.id === task.projectId)
  const transfer = task.teamChanges.findLast(c => c.kind === 'transfer')
  const extensionTarget = transfer?.agentId ? transfer : task
  const { phase, description } = summarize(task)
  const [last] = task.runs
  // Polling may insert a later run while the reader is open on the unversioned route.
  const [pinned, pin] = useState<string>()
  useEffect(() => { pin(undefined) }, [runId])
  const version = runId ? executionRoot(task, runId) : pinned
  const answerTo = last?.status === 'succeeded' && !last.submission && !last.feedback && last.question ? last.sourceRunId : null
  const defaultRunId = task.completion?.runId ?? task.acceptedRunId ?? (reopened(task) ? advanceFrom(task)?.id : answerTo ?? last?.id)
  const run = version ? task.runs.find((r) => r.id === version) : (task.runs.find((r) => r.id === defaultRunId) ?? last)
  const report = useReport(run && !queued(run) ? run : undefined)
  if (version && !run)
    return (
      <p className="notice">
        没有找到指定的调查记录。<a href={taskLink(task)}>返回这件工作</a>
      </p>
    )
  const questions = waiting(task)
  const internal = task.parentTaskId || task.internal?.length ? internalProgress([task]) : ''
  const [live] = activeRuns(task)
  const attempts = [...task.runs, ...task.reviews].filter(r => r.workRevision === task.workRevision)
  const backoff = attempts.filter(r => r.supervision?.state === 'retry' && !task.closedAt && !task.canceledAt && r !== live)
  const stopping = task.canceledAt && attempts.some(r => r.status === 'running')
  const stoppable = live ? [live, ...backoff] : backoff
  const failed = attempts.filter(r => r.status === 'failed')
  const previous = deliveries(task).find(r => !r.rejectedAt)
  const historical = task.internalOf != null && !!task.archivedAt
  const canAct = !historical && !live && !task.closedAt && !task.canceledAt && !questions.some((q) => !q.answer)
  const asked = run && questionFor(task, run)
  const delivery = run && deliveries(task).includes(run)
  const canReview = delivery && !isStage(run) && canAct && report.data
  const incomplete = run && (['failed', 'interrupted'].includes(run.status) || (run.feedback && run.status === 'stopped'))
  const continued = run && task.runs.find(r => r.retryOf === run.id)
  const scopeChanged = run && (run.cwd ? run.sourceProjectId !== project?.id : !!project?.resources.length)
  const changedCode = scopeChanged && run.access
  const selected = selection && selection.runId === run?.id ? selection.id : undefined
  const viewing = run && selected !== undefined ? { ...run, release: run.releases?.find(item => item.id === selected) } : run
  const history = viewing?.release
  const action = history?.relation === 'older' ? '回退服务' : history?.relation === 'current' ? '当前运行中'
    : history?.relation || history?.rollbackId || (selected && !history) ? undefined
    : history && history.status !== 'succeeded' ? '重试上线此版本' : run?.release ? '重新合并此交付' : '上线此版本'
  const canRelease = !historical && delivery && !isStage(run) && action && !releaseBlock(run, receipts[run.id])
  // A long brief must not precede a decision, an answer or the stop control.
  const selecting = phase === '待你选择' && pendingSelections(task).length > 0
  const focused = !!(selecting || delivery || stoppable.length || questions.length || task.closedAt || task.canceledAt || phase === '需跟进')
  const startFrom = delivery && !isStage(run) && project && run.sourceProjectId === project.id && run.access === 'develop' && run.revision
    ? { taskId: task.id, runId: run.id, tree: run.revision } : undefined
  const related = task.consultations.filter(m => m.runId === run?.id ||
    executionRoot(task, m.runId) === run?.id || questions.some(e => e.runId === m.runId))
  const posts = changes(task).map((change) => ({ task, change }))
  const reply = task.board.find((e) => e.id === run?.replyTo)
  const props = { desk, task, refresh }
  async function send(path: string, data: object, afterSave?: (result: { id: string }) => void) {
    setBusy(true)
    fail('')
    try {
      const result = await api(path, data)
      afterSave?.(result)
      await refresh()
    } catch (e) {
      fail(String(e))
    } finally {
      setBusy(false)
    }
  }
  const archive = !historical && (
    <button className="archive-work" disabled={busy}
      onClick={() => void send(`/tasks/${task.id}/archive`, { archived: !task.archivedAt })}>
      {task.archivedAt ? <><ArchiveRestore />移出归档</> : <><Archive />归档工作</>}
    </button>
  )
  const dependencies = <Dependencies key={task.id} {...props} />
  const responsibility = <Responsibility {...props} selecting={selecting} advance={(agentId, transferId) => show({ action: 'advance', transferId, agentId })} />
  const connections = run && <>
    {run.question && (
      <div className="connection">
        {run.sourceRunId && (
          <a href={taskLink(task, run.sourceRunId)}>
            <CornerDownRight />
            基于{attempt(task, run.sourceRunId)}成果
          </a>
        )}
        {delivery
          ? <details><summary>补充要求</summary><p>{run.question}</p></details> : <p>{run.question}</p>}
      </div>
    )}
    {run.resumedFrom && <div className="connection">
      <a href={taskLink(task, run.resumedFrom)}>收到{attempt(task, run.resumedFrom)}推进的反馈后自动继续</a>
    </div>}
    {reply && (
      <div className="connection">
        <a href={taskLink(task, reply.runId!)}>{reply.environmentResolvedAt ? '系统解除项目阻塞后继续' : '依据你的答复继续'}</a>
        <p>{reply.answer}</p>
      </div>
    )}
    {asked?.environmentResolvedAt && <div className="connection">
      {asked.text}<p>工作台已解除环境阻塞</p>
      {asked.continuationId && <a href={taskLink(task, asked.continuationId)}>查看接续开发</a>}
    </div>}
    {asked?.answer && !questions.includes(asked) && (
      <div className="connection">
        {asked.text}
        <p>我答复：{asked.answer}</p>
        {asked.continuationId && <a href={taskLink(task, asked.continuationId)}>查看答复后的执行</a>}
      </div>
    )}
  </>
  const correspondence = related.length > 0 && (
    <details className="correspondence" open={!delivery || questions.length > 0}>
      <summary>相关咨询 · {related.length} 封</summary>
      {related.map((m) => (
        <button key={m.id} onClick={() => openChat({ kind: 'thread', id: m.id })}>
          <Mail />
          {m.fromName} 向 {m.toName} 咨询 · {mailLabel(m)}
          <span className="end">查看原信</span>
        </button>
      ))}
    </details>
  )
  const author = run && <span className="run-author">
    <strong className="cut">{run.executor}</strong>
    {run.presetName && run.presetId !== 'base' && <small className="cut" title={run.presetName}>
      <span>预设 · </span>{run.presetName}
    </small>}
  </span>
  const cancel = <CancelTask key={task.id} task={task} refresh={refresh} />
  const accept = (run: RunSummary, accepted?: () => void) => show({ action: 'accept', run, accepted })
  const reviewActions = canReview && acceptanceRequested(task, run) && <>
    <button className="art-accept" onClick={() => accept(run)}><Check />验收任务</button>
    {cancel}
  </>
  const prompts = questions.toSorted((a, b) => Number(b.runId === runId) - Number(a.runId === runId) || Number(!!a.answer) - Number(!!b.answer))
    .map(q => <Question key={q.id} {...props} entry={q} live={!!live} answerFirst />)
  return (
    <>
      <div className="paper panel">
        <section className="work-main">
          <header className={focused ? 'brief focused' : 'brief'} data-context-section="overview" data-context-label="工作概览">
            <div className="line work-meta">
              <span className="cut" title={project?.path}>{project?.name || '独立工作'}</span>
              <span>#{task.id}</span>
              {task.priority !== '普通' && <small>{task.priority}优先级</small>}
              <span className="phase" data-phase={phase}>{phase === '进行中' && live && queued(live) ? '排队中' : phase}</span>
              {(!task.acceptedAt || task.canceledAt) && archive}
            </div>
            <h1>{task.goal}</h1>
            {task.internalOf != null && <a href={`#desk/${task.internalOf}`}>历史工单 · 返回子任务 #{task.internalOf} 的内部执行</a>}
            {desk.codexFastProviders && <div className="line">
              <FastButton enabled={!!task.codexFast} disabled={busy}
                toggle={() => void send(`/tasks/${task.id}/codex-fast`, { codexFast: !task.codexFast })}/>
              <small className="flex">工作 #{task.parentTaskId ?? task.id} 和所有子任务共用。支持 Fast 的模型从下次请求起生效。</small>
            </div>}
            {desk.extensionHost && <ExtensionCommands
              path={`/tasks/${task.id}/extensions`} version={desk.extensionCatalog}
              agent={desk.agents.find(a => a.id === extensionTarget.agentId)} presetId={extensionTarget.presetId}
              status={task.extensionStatus} flags={task.extensionFlags} disabled={busy} refresh={refresh}/>}
            {!historical && !task.closedAt && !task.canceledAt && <section className="sb-origin" aria-label="当前推进">
              <strong>负责人：{task.owner}</strong> · {phase === '进行中' && live?.modelQueued ? `${live.executor} 等待模型来源` : description}
              <div className="line">
                {failed.map(r => <a key={r.id} href={taskLink(task, r.parentRunId ?? r.id)}>
                  {r.executor} · {attempt(task,r.parentRunId ?? r.id)}{r.parentRunId ? '协作' : '执行'}失败
                </a>)}
                {previous && previous !== run && <a href={taskLink(task, previous.id)}>
                  {!delivery && '查看已有成果：'}
                  {isStage(previous) ? '阶段稿（有缺口）' : runLabel(task, previous)} · {attempt(task, previous.id)} · {previous.executor}
                </a>}
              </div>
            </section>}
            {task.candidateStart && <div className="sb-origin">{task.startDetached && '历史'}候选起点 · {task.candidateStart.tree}</div>}
            {task.startFrom && <CodeOrigin desk={desk} start={task.startFrom} detached={task.startDetached}/>}
            {task.workflowStatus && <a href={'#capabilities/workflows/' + task.id}>
              {task.canceledAt ? '查看工作流记录' : task.workflowStatus === 'approval' ? '工作流待确认' : task.workflowStatus === 'failed' ? '工作流失败，查看并重试'
                : task.workflowStatus === 'paused' ? '工作流已暂停，查看并继续' : '查看工作流进度'}
            </a>}
            {!focused && <>
              {task.context && <p>{task.context}</p>}
              <div className="line owner">{task.creator} 提出于 {time(task.createdAt)}</div>
              {!task.requirements?.length && task.criteria && <div className="criteria" data-context-section="requirements" data-context-label="验收要求"><CheckCheck /><span>验收要求</span><div>{task.criteria}</div></div>}
            </>}
            <div className="line brief-links">
              {focused && <button onClick={() => showMaterials(true)}>
                <FileText />{task.context ? '背景与验收要求' : '目标与验收要求'}
              </button>}
              <button className="discussion-link" onClick={() => blackboard.current?.scrollIntoView()}>
                <span>讨论<span className="discussion-detail">与决定</span> · {task.board.length}</span><ChevronDown />
              </button>
              {!historical && !reviewActions && cancel}
              {!historical && <button className="move-project" onClick={() => move(true)}><FolderInput />更改所属项目</button>}
            </div>
          </header>
          {error && <div role="alert">{error}</div>}
          {task.canceledAt && <div className="line canceled-work">
            <div>
              <strong>已于 {time(task.canceledAt)} 取消</strong>
              <p>重新开启后可继续安排工作，不会自动执行。{task.archivedAt && '这项工作仍会留在归档中。'}</p>
            </div>
            <button disabled={busy || !!stopping} onClick={() => void send(`/tasks/${task.id}/reopen`, { canceledAt: task.canceledAt })}>
              {stopping ? '正在停止执行…' : '重新开启'}
            </button>
          </div>}
          {task.acceptedAt && !task.canceledAt && (
            <div className="verdict line">
              <div>
                <div className="line"><CheckCheck />已验收
                  {task.acceptedRunId && <a href={taskLink(task, task.acceptedRunId)}>{attempt(task, task.acceptedRunId)}成果</a>}
                  <small>{time(task.acceptedAt)}</small>
                </div>
                <p>{task.archivedAt ? '已归档，可在' : '尚未归档，仍在'}「{project?.name || '独立工作'}」的{task.archivedAt ? '归档页' : '已验收分组'}。</p>
              </div>
              {archive}
              {!!task.acceptances?.length && <div className="line after-actions">
                <button onClick={() => selectAfter('note')}>补充意见</button>
                <button onClick={() => selectAfter('reopen')}>重新打开</button>
                <button className="primary" onClick={() => selectAfter('continue')}>继续推进</button>
              </div>}
            </div>
          )}
          <Completion task={task} reading={run?.id} refresh={refresh} />
          {reopened(task) && <p className="notice">已指定继续起点，尚未启动执行。历史判断不代替本次核对。</p>}
          <AcceptanceHistory task={task} />
          {!task.canceledAt && stoppable.map(target => {
            const retry = target.supervision?.state === 'retry'
            const id = target.parentRunId ?? target.id
            const wait = queueReason(target)
            return <div className="line progress" data-queued={!!wait} key={target.id}>
              <strong className="flex">{target.executor} · {wait ?? `${attempt(task, id)}${target.nextStep || target.parentRunId ? '分工' : '执行'}`}
                {retry && ' · 等待自动重试'}</strong>
              {id !== run?.id && <a href={taskLink(task, id)}>查看进度</a>}
              <button className="danger" disabled={busy} onClick={() => void send(`/runs/${target.id}/stop`, {})}>
                <Square />
                {retry ? '停止自动接续' : wait ? '取消排队' : target.nextStep ? '停止本轮协作' : '中止本次执行'}
              </button>
            </div>
          })}
          {prompts}
          {selecting && dependencies}
          {canAct && !delivery && (!asked || !mayResume(task, run!) || scopeChanged) && (
            <div className="setup">
              {!run && !task.ownerAgentId && (
                <>
                  <h2>下一步由你安排</h2>
                  <p>{project ? '可以先讨论，或让成员在独立副本中调查、修改和测试。' : '可以先讨论，或请同事根据已有材料调研。无需关联项目。'}</p>
                </>
              )}
              {desk.agents.length ? (
                <button className={task.ownerAgentId || selecting ? '' : 'primary'} onClick={() => show(run && !scopeChanged && !incomplete ? { action: 'retry', run } : { action: 'start' })}>
                  <Send />
                  {scopeChanged ? '按当前范围委派' : incomplete ? '另行委派' : task.ownerAgentId ? '单独委派' : run?.sourceRunId ? '重新补充' : run ? '再次委派' : '安排工作'}
                </button>
              ) : (
                <button onClick={() => edit({ kind: 'agent' })}>添加成员</button>
              )}
            </div>
          )}
          <div className="work-detail">
            <WorkPlan {...props} run={run} delivery={delivery} />
            {!task.parentTaskId && task.internalOf == null && <TaskFamily {...props} />}
            {!selecting && dependencies}
          </div>
          <section className="blackboard" aria-label="任务黑板" ref={blackboard} data-context-section="blackboard" data-context-label="共享黑板">
            <div className="line">
              <h2>共同讨论与决定</h2>
              <small>这件工作的共享黑板</small>
            </div>
            <Compose {...props} />
            <Stream entries={posts} openChat={openChat} postTarget={postTarget} />
          </section>
        </section>
        <section ref={results} className="work-results" aria-label="成果与协作" data-task-id={task.id} data-reading-id={delivery ? run.id : undefined}>
          <h2 className="results-title">{delivery ? '交付与核验' : run ? '执行与协作' : '工作责任'}</h2>
          <DeliveryFacts task={task} desk={desk} reading={delivery ? run.id : undefined} />
          {internal && <details className="internal-executions">
            <summary>{internal}</summary>
            {task.runs.map(parent => task.reviews.some(r => r.parentRunId === parent.id) && <section key={parent.id}>
              <a href={taskLink(task, parent.id)}>{attempt(task, parent.id)} · {parent.executor} 安排 · {runLabel(task, parent)}</a>
              <Reviews task={task} run={parent}/>
            </section>)}
            {task.internal?.map(item => <StationExecution key={item.runId} taskId={task.id} item={item}/>)}
          </details>}
          {run?.method && <p className="run-method">
            {run.method.invoke ? '本次选定' : '沿用修订'} · {run.method.name} · <code title={run.method.revision}>{run.method.revision.slice(0, 8)}</code>
          </p>}
          {run && !(asked && questions.includes(asked) && task.runs.length === 1) && (
            <section className="reading">
              <div className="line runhead">
                {run.agentId && !run.agentDeleted ? (
                  <button
                    className="contact"
                    title={`${run.executor} · 私聊，带上工作 #${task.id}${delivery ? ' 与所读交付' : ''}`}
                    onClick={() => openChat({ kind: 'person', id: run.agentId! })}
                  >
                    <Avatar id={run.agentId} size={32} />
                    {author}
                    <MessageSquare />
                  </button>
                ) : author}
                <span className={'pill ' + (queued(run) ? 'queued' : run.status)} data-kind={run.submission?.kind}>
                  {!run.agentId ? '旧版样本' : runLabel(task, run)}
                </span>
                <select
                  className="end"
                  aria-label="切换执行记录"
                  value={run.id}
                  onChange={(e) => {
                    location.hash = taskLink(task, e.target.value)
                  }}
                >
                  {task.runs.map((r) => (
                    <option value={r.id} key={r.id}>
                      {attempt(task, r.id)}
                      {r.nextStep ? '分工' : r.resumedFrom ? '汇总' : r.question ? '补充' : r.replyTo ? '继续' : r.transferId ? '推进' : r.revision ? '开发' : '委派'}
                      {r !== run ? ' · ' + r.executor : ''}
                    </option>
                  ))}
                </select>
              </div>
              {run !== last && (
                <a className="latest" href={taskLink(task, last.id)}>
                  当前查看较早记录，查看{attempt(task, last.id)}执行 · {isStage(last) ? '阶段稿（有缺口）' : runLabel(task, last)} <ArrowRight />
                </a>
              )}
              <RunSchedule run={run}/>
              {run.agentId && !run.slot?.queued && <Execution key={`execution:${run.id}`} kind="run" id={run.id} lab={desk.lab}
                active={run.status === 'running'} modelQueued={run.modelQueued}
                compact={run.status === 'succeeded' && !run.parentRunId && !!run.sessionId}/>}
              {run.sessionFrom && run.sessionMode && <div className="connection">
                <a href={taskLink(task, run.sessionFrom)}>
                  {run.sessionMode === 'resume' ? `已恢复并续用${attempt(task, run.sessionFrom)}执行的会话`
                    : run.sessionMode === 'fork' ? `从${attempt(task, run.sessionFrom)}执行结束处分叉新会话`
                    : run.sessionMode === 'rebuild' ? `依据${attempt(task, run.sessionFrom)}执行的工作记录重建会话`
                    : `基于${attempt(task, run.sessionFrom)}执行的共享材料，新建独立会话`}
                </a>
              </div>}
              {run.retryOf && <a href={taskLink(task, run.retryOf)}>接续{attempt(task, run.retryOf)}执行</a>}
              {continued && <a href={taskLink(task, continued.id)}>查看后续尝试：{attempt(task, continued.id)}执行</a>}
              {run.supervision ? <p className="notice">{supervisionProgress(run)}</p> : run.recovery && <p className="notice">{run.recovery}</p>}
              {run.status === 'running' && !queued(run) && run.promptDeliveryState && <p>{run.promptDeliveryState === 'unsent' ? '准备中，尚未投递要求' : run.promptDeliveryState === 'unknown' ? '已开始投递，等待接收记录' : '要求已接收，正在执行'}</p>}
              {!delivery && connections}
              {!internal && !delivery && (!asked || !questions.includes(asked)) && <Reviews task={task} run={run} />}
              {!run.supervision && run.error && <div role="alert">{executionError(run.error)}</div>}
              {!run.supervision && run.status === 'interrupted' && <p>服务退出时调查中断，记录已保留，没有自动重试。</p>}
              {incomplete && <div className="notice">
                <p>{run.promptDeliveryState === 'unsent' ? run.supervision ? '本次要求未送达。' : '本次要求未送达。请排除故障后继续。'
                  : run.promptDeliveryState === 'received' ? '要求已接收。继续前将核对已有结果，不重复投递原要求。'
                  : '送达状态未知。请核对原会话和工具记录，不能直接重发。'}</p>
                {!run.supervision && run.lastActivity && <p>最后活动：{run.lastActivity}（不代表完成）</p>}
                {run.access && <p>{run.revision ? `阶段快照：${run.revision.slice(0, 12)}，不是交付。` : '没有已确认的代码变更，请核对原版快照。'}</p>}
                {task.workflowRunId === run.id && <p>请在工作流中重试当前步骤。</p>}
                {canAct && !run.feedback && task.workflowRunId !== run.id && !continued && !scopeChanged && run.workRevision === task.workRevision && !run.agentDeleted &&
                  (run.promptDeliveryState === 'unsent' || run.promptDeliveryState === 'received') &&
                  <button disabled={busy} onClick={() => void send(`/runs/${run.id}/retry`, { requestId: `continue:${run.id}` },
                    result => { location.hash = taskLink(task, result.id) })}>核对并继续</button>}
              </div>}
              {canAct && run.feedback && <FeedbackContinuation task={task} run={run} started={id => {
                location.hash = taskLink(task, id)
                void refresh()
              }}/>}
              <ReleaseStatus run={viewing!} receipt={receipts[run.id]} select={id => selectRelease({ runId: run.id, id })} />
              {queued(run) ? null : report.error ? (
                <div className="line" role="alert">
                  报告加载失败：{report.error}<button onClick={report.reload}>重新加载</button>
                </div>
              ) : report.data ? (
                <Report key={returnTo ? `inquiry:${returnTo.id}` : run.id} returnTo={returnTo} run={run} data={report.data} asked={!!asked} task={delivery ? task : undefined}
                  onStart={startFrom ? () => edit({ kind: 'task', startFrom }) : undefined}
                  reviewActions={reviewActions}
                  onAccept={canAct ? accept : undefined}
                  onRead={(open, primary) => {
                    if (delivery && primary) rememberReading?.(primary)
                    if (!runId && (open || run.id === defaultRunId)) pin(open ? run.id : undefined)
                  }}
                  onInquiry={delivery ? id => openChat({ kind: 'thread', id }) : undefined}
                  onReview={!historical && delivery && !task.closedAt && !task.canceledAt ? (target, remaining, anchor) => {
                    if (!runId) pin(run.id)
                    evaluateRun({ run: target, remaining, anchor })
                  } : undefined} />
              ) : (
                <small>正在读取本次调查…</small>
              )}
              {run.overall && <>
                <DeliveryBasis task={task} desk={desk} basis={run.overall} />
                {delivery && <Inquiry key={run.id} run={run} open={id => openChat({ kind: 'thread', id })} />}
              </>}
              {delivery && connections}
              {!internal && delivery && <Reviews task={task} run={run} />}
              {!delivery && run.revision && project && run.sourceProjectId === project.id && canAct && ['stopped','failed'].includes(run.status) &&
                <button onClick={() => show({ action: 'more', run })}>基于此版继续</button>}
              {(canReview || canRelease) && (
                <footer className="line judgment">
                  <small className="flex">
                    {attempt(task, run.id)}成果 · {run.executor}
                  </small>
                  {canRelease && <button className="release-action" disabled={action === '当前运行中'} onClick={() => show({ action: 'release', run: viewing! })}>
                    <Rocket />{action}
                  </button>}
                  {canReview && (changedCode
                    ? <button onClick={() => show({ action: 'start' })}>按当前范围委派</button>
                    : <button onClick={() => show({ action: 'more', run })}>要求补充</button>)}
                </footer>
              )}
              <GitStatus run={viewing!} receipt={receipts[run.id]} refresh={refresh} />
            </section>
          )}
          {responsibility}
          {correspondence}
          <TaskInquiries task={task} letters={letters} openChat={openChat} />
          {!task.requirements?.length && !delivery && focused && task.criteria && <section className="task-family work-criteria" data-context-section="requirements" data-context-label="验收要求">
            <h2>验收要求</h2>
            <p>{task.criteria}</p>
          </section>}
        </section>
      </div>
      {moving && <MoveProject {...props} runId={runId} close={() => move(false)} register={() => {
        move(false)
        edit({ kind: 'project' })
      }} />}
      {materials && <Modal title="工作目标与验收要求" close={() => showMaterials(false)}>
        <div className="brief-materials">
          <h3>{task.goal}</h3>
          <small>{task.creator} 提出于 {time(task.createdAt)}</small>
          <h3>验收要求</h3><p>{task.criteria || '未填写'}</p>
          {task.context && <><h3>工作背景</h3><p>{task.context}</p></>}
        </div>
      </Modal>}
      {after && !task.canceledAt && <AfterAcceptance desk={desk} task={task} action={after} close={() => selectAfter(undefined)} saved={() => {
        selectAfter(undefined)
        if (after === 'note') {
          void refresh().then(() => blackboard.current?.scrollIntoView())
        } else {
          pin(undefined)
          location.hash = taskLink(task)
          void refresh()
        }
      }} />}
      {review && !task.canceledAt && <ReviewOpinion {...props} {...review} close={() => evaluateRun(undefined)} />}
      {intent && (!task.canceledAt || intent.action === 'release') && <Action {...props} intent={intent} close={() => show(undefined)}
        receipt={'run' in intent ? receipts[intent.run.id] : undefined}
        released={(id, receipt) => { selectRelease(undefined); record(all => ({ ...all, [id]: receipt })) }} />}
    </>
  )
}

function RunSchedule({ run }: { run: RunSummary }) {
  const wait = queueReason(run)
  if (!wait && !run.investment) return null
  return <div className="sb-origin">
    {wait && <div role="status"><strong>{wait}</strong>{run.slot?.queued && ` · ${slotProgress(run)}`}</div>}
    {!!run.exclusive?.length && <div>独占资源：{run.exclusive.join('、')}</div>}
    {run.investment && investmentNote(run.investment)}
  </div>
}

function Reviews({ task, run }: { task: Task; run: RunSummary }) {
  return task.reviews.filter(r => r.parentRunId === run.id).map(r => <Review key={r.id} task={task} review={r} />)
}

function Review({ task, review }: { task: Task; review: RunSummary }) {
  const [open, toggle] = useState(false)
  const report = useReport(open && !queued(review) ? review : undefined)
  return <details className="review-note" onToggle={e => toggle(e.currentTarget.open)}>
    <summary>
      <Avatar id={review.agentId!} size={24} /> {review.executor}{review.presetName && review.presetId !== 'base' && ' · ' + review.presetName} 的{review.access === 'develop' ? '开发' : review.assignment ? '调查' : '复核'}
      {(task.parentTaskId || review.status !== 'succeeded') && ` · ${runLabel(task, review)}`}
      {task.reviews.some(r => r.parentRunId === review.id) && ' · 含内部分工'}
    </summary>
    {review.assignment && <p>{review.assignment}</p>}
    {open && <>
      <Reviews task={task} run={review}/>
      {report.data?.hasArtifact && <StationArtifact taskId={task.id} runId={review.id}/>}
      <RunChecks task={task} run={review} delivery={false} />
    </>}
    {review.supervision ? <p>{supervisionProgress(review)}</p> : review.error && <div role="alert">{executionError(review.error)}</div>}
    <RunSchedule run={review}/>
    {review.slot && !queued(review) && <p>{slotProgress(review)}</p>}
    {queued(review) ? null : report.data ? <Report run={review} data={report.data} asked={false} /> :
      report.error ? <button onClick={report.reload}>重新加载复核</button> : <small>读取中…</small>}
  </details>
}

function MoveProject({ desk, task, runId, refresh, close, register }: Work & {
  runId?: string; close: () => void; register: () => void
}) {
  const [fromProjectId] = useState(task.projectId)
  const [target, select] = useState(fromProjectId)
  const [busy, save] = useState(false)
  const [error, fail] = useState('')
  const current = desk.projects.find(p => p.id === fromProjectId)
  const destination = desk.projects.find(p => p.id === target)
  const changed = fromProjectId !== task.projectId
  async function submit() {
    const origin = location.hash
    save(true)
    try {
      await api(`/tasks/${task.id}/project`, { fromProjectId, projectId: target })
      if (location.hash === origin && /^#(?:events|project)\//.test(origin)) location.replace(taskLink(task, runId))
      await refresh()
      close()
    } catch (e) {
      fail(String(e))
      save(false)
    }
  }
  return <Modal title="更改所属项目" close={busy ? () => {} : close}>
    <form className="sb-editor" onSubmit={e => { e.preventDefault(); void submit() }}>
      <div>工作 #{task.id} · 当前：{current?.name ?? '独立工作'}</div>
      <label>移至
        <select aria-label="目标项目" value={target ?? ''} data-initial-focus disabled={busy}
          onChange={e => { select(e.target.value ? Number(e.target.value) : null); fail('') }}>
          <option value="">独立工作（不关联项目）</option>
          {desk.projects.map(p => <option key={p.id} value={p.id}>{p.name} · #{p.id}</option>)}
        </select>
      </label>
      {destination && <small className="sb-project-path">{destination.path}</small>}
      <div className="sb-scope">
        <div>保留负责人、讨论、交付和验收记录，不自动启动执行。
          <br/>{target ? '新委派使用目标项目的隔离副本，不带入其他项目的代码。' : '新委派不再访问项目文件。'}
          {(task.runs.length > 0 || task.workflowStatus) && '已有执行、工作流和按答复继续仍沿用原范围。'}
        </div>
      </div>
      {(changed || error) && <div role="alert">{changed ? '所属项目已变更，请关闭后重新选择。' : error}</div>}
      <footer className="line move-actions">
        {desk.practice !== 'active' && <button type="button" disabled={busy} onClick={register}>登记项目</button>}
        <button type="button" className="end" disabled={busy} onClick={close}>取消</button>
        <button className="primary" disabled={busy || changed || target === fromProjectId}>{busy ? '保存中…' : '确认更改'}</button>
      </footer>
    </form>
  </Modal>
}

export function Question({ entry, task, refresh, desk, live, answerFirst }: Work & {
  entry: BoardEntry; live: boolean; answerFirst?: boolean
}) {
  const [text, write] = useDraft('answer:' + entry.id)
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const source = task.runs.find((r) => r.id === entry.runId)!
  const resumeAllowed = mayResume(task, source)
  const consultants = source.consultants.filter(a => desk.agents.some(member => member.id === a.id))
  const basis = task.board.findLast((e) => e.runId === source.id && e.kind === 'note' && e.id < entry.id)
  const [expanded, expand] = useState(false)
  const report = useReport(expanded ? source : undefined)
  async function answer(resume: boolean) {
    setBusy(true)
    fail('')
    try {
      const origin = location.hash
      const { id } = await api(`/board/${entry.id}/answer`, { text: entry.answer ?? text, resume, developmentProjectId: entry.developmentProjectId ?? null })
      write('')
      await refresh()
      if (id && location.hash === origin && origin.endsWith('/' + source.id) && !document.querySelector('dialog[open]')) {
        location.hash = taskLink(task, source.autonomous ? undefined : id)
      }
    } catch (e) {
      fail(String(e))
    } finally {
      setBusy(false)
    }
  }
  const references = <>
    {basis && <blockquote><Formatted text={basis.text} /></blockquote>}
    {!answerFirst ? task.reviews.some(r => r.parentRunId === source.id) && <a href={taskLink(task, source.id)}>查看内部执行与回报</a>
      : !task.parentTaskId && !task.internal?.length && <Reviews task={task} run={source} />}
  </>
  return (
    <section className="question">
      <h2 className="line">
        <CircleHelp />
        {entry.author} {entry.answer ? '已收到答复，尚未继续' : '等你答复'}
      </h2>
      {!answerFirst && references}
      {entry.remainingQuestion && <small>工作台已核对项目，以下问题仍需要你答复。</small>}
      <p>{entry.remainingQuestion ?? entry.text}</p>
      {!entry.answer && entry.requirementChoices && <div>
        <small>选定下列答复，提交时同步更新所列要求。其他留言只作答复。</small>
        {entry.requirementChoices.map((choice, i, all) => {
          const label = all.some(c => c !== choice && c.answer === choice.answer) ? `${choice.key}：${choice.answer}` : choice.answer
          return <p key={i}>
            <button aria-pressed={text.trim() === label} disabled={busy} onClick={() => write(label)}>{label}</button>{' '}
            要求 {choice.key}：{choice.before === choice.text ? '维持 ' : ''}
            {text.trim() === label && choice.before !== choice.text ? <span className="answer-change" aria-live="polite">
              <del>{choice.before}</del><ins>{choice.text}</ins>
            </span> : choice.text}
          </p>
        })}
      </div>}
      {entry.answer ? (
        <p>你的答复：{entry.answer}</p>
      ) : (
        <textarea
          aria-label="答复内容"
          rows={2}
          disabled={busy}
          placeholder="告诉团队你的取舍或下一步…"
          value={text}
          onChange={(e) => write(e.target.value)}
        />
      )}
      <small>
        {resumeAllowed ? <>继续时沿用 {source.provider} / {source.model} {entry.developmentProjectId ? `，在工作台项目 #${entry.developmentProjectId} 的新隔离副本开发和执行命令` : entry.developmentProjectId === null ? '，需先核对登记项目及开发授权' : <>与原工作范围{source.cwd !== (desk.projects.find(p => p.id === task.projectId)?.path ?? null) && `（${source.cwd ?? '独立工作'}，不是当前归属）`}</>}
        {source.access === 'develop' && `，可在${(source.revision ?? task.startFrom?.tree)?.slice(0, 12) || '原副本'} 中继续修改和执行命令`}
        {consultants.length > 0 && `，可与 ${consultants.map((a) => a.name).join('、')} 协作`}。
        {desk.lab ? '模拟模型，不计费。' : '会调用模型，可能产生费用。'}</> : source.agentDeleted ? '提问成员已删除。答复将留在黑板，可以另行委派。' : task.dependencies?.some(p => p.withdrawn && p.attempts?.includes(source.id)) ? '原接续已撤下。答复将留在黑板，请由当前负责人重新安排。' : '负责人已变更。答复将留在黑板，请由当前负责人安排下一步。'}
      </small>
      {error && <div role="alert">{error}</div>}
      <div className="line">
        <button className="quiet" aria-expanded={expanded} onClick={() => expand(!expanded)}>
          {expanded ? '收起依据' : '提问依据'}
        </button>
        {!entry.answer && (
          <button className="end" disabled={busy || !text.trim()} onClick={() => void answer(false)}>
            仅记录答复
          </button>
        )}
        {resumeAllowed && <button
          className="primary"
          disabled={busy || live || (!entry.answer && !text.trim())}
          onClick={() => void answer(true)}
        >
          {entry.answer ? '按答复继续' : '答复并继续'}
        </button>}
      </div>
      {answerFirst && references}
      {expanded &&
        (report.data ? (
          <Report run={source} data={report.data} asked />
        ) : report.error ? (
          <button onClick={report.reload}>加载失败，重新加载</button>
        ) : (
          <small>读取中…</small>
        ))}
    </section>
  )
}

function Action({ task, desk, refresh, intent, close, receipt, released }: Work & {
  intent: Intent; close: () => void; receipt?: Receipt; released: (id: string, receipt: Receipt) => void
}) {
  const run = 'run' in intent ? intent.run : undefined
  const advance = intent.action === 'advance'
  // Frozen when the form opens: a later move of this task must be rejected by
  // the server, not silently adopted; the same applies to the pending attach.
  const [attach] = useState(advance && !task.projectId ? task.advanceProject : undefined)
  const [projectId] = useState(task.projectId ?? attach?.id ?? null)
  const [assignment, set] = useState(() => {
    if (advance) return initialAssignment(intent.agentId, task.teamChanges.find(c => c.id === intent.transferId)?.presetId)
    const id = run?.agentId ?? task.agentId
    return desk.agents.some(a => a.id === id) ? initialAssignment(id, run ? run.presetId : task.presetId) : initialAssignment(null)
  })
  const [question, ask] = useDraft(intent.action + ':' + run?.id)
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const request = useRef('')
  const [repairId, setRepair] = useState<number>()
  const transfer = task.teamChanges.findLast(c => c.kind === 'transfer')
  const repairOwner = !task.closedAt && !task.canceledAt && transfer?.agentId ? desk.agents.find(a => a.id === transfer.agentId) : undefined
  const repairTransferId = repairOwner && repairId === transfer?.id ? repairId : undefined
  const [latestRunId] = useState(task.runs[0]?.id)
  const versions = requirementVersions(task.requirements ?? [])
  const [openedVersions] = useState(versions)
  const accept = intent.action === 'accept'
  const more = intent.action === 'more'
  const unavailable = (more || accept) && (!!task.closedAt || !!activeRuns(task).length || waiting(task).some(q => !q.answer) ||
    (accept && (openedVersions !== versions || latestRunId !== task.runs[0]?.id || !deliveries(task).some(r =>
      r.id === run?.id && r.revision === run.revision && r.workRevision === task.workRevision && !r.rejectedAt))))
  const release = intent.action === 'release' || (more && isReleaseCommand(question)) ? intent.run : undefined
  const target = release && task.runs.find(r => r.id === release.id && r.revision === release.revision)
  const rollback = intent.action === 'release' && release?.release?.relation === 'older' ? release.release : undefined
  const candidateId = !rollback && release?.overall?.candidateId
  const candidate = task.candidates?.find(c => c.id === candidateId)
  const [preview, setPreview] = useState<CandidatePreview>()
  const previewPath = candidateId && `/tasks/${task.id}/release-preview/${release!.id}`
  useEffect(() => {
    setPreview(undefined)
    if (!previewPath) return
    let active = true
    api(previewPath).then(data => { if (active) setPreview(data) }, e => { if (active) fail(String(e)) })
    return () => { active = false }
  }, [previewPath])
  const changed = release && target && (release.runningService?.releaseId !== target.runningService?.releaseId ||
    (candidateId && (!candidate || target.overall?.candidateId !== candidateId)) ||
    (rollback && !target.releases?.some(r => r.id === rollback.id && r.relation === 'older' && r.service?.version === rollback.service?.version)))
  const blocked = changed ? '运行版本或目标已变化，请返回核对最新比较。' : target ? releaseBlock(target, receipt) : '此版本不可上线，请重新查看成果。'
  const prior = more ? run : advance ? advanceFrom(task)
    : task.runs.find(r => r.id === run?.sourceRunId) ?? (task.startingRunId ? advanceFrom(task) : undefined)
  const project = desk.projects.find(p => p.id === projectId)
  const pinned = more || run?.sourceRunId || (!task.startDetached && (task.startFrom || task.candidateStart))
  const [snapshot] = useState(!advance && !pinned && prior?.isolatedAcceptance ? prior : undefined)
  const [resourceKey, selectResource] = useState(snapshot && project?.resources.length === 1 ? 'inspect' : '')
  const inspection = resourceKey === 'inspect' ? snapshot : undefined
  const canChooseMethod = !accept && !more && !run?.sourceRunId && !release && !inspection
  const { methods, reload, rejectRevision } = useMethods(canChooseMethod)
  const [method, selectMethod] = useState<{ revision: string } | { cleared: string }>({ revision: '' })
  const selectedMethod = canChooseMethod && 'revision' in method ? methods?.find(m => m.revision === method.revision) : undefined
  const disabled = release ? !!blocked || (!!candidateId && !preview) :
    selectedMethod?.stale || unavailable || (!accept && !desk.agents.some(a => a.id === assignment.agentId)) || (more && !question.trim())
  const resource = pinned || inspection ? undefined : snapshot ? null : resourceChoice(project, resourceKey)
  const path = pinned ? prior?.cwd ?? project?.path : project?.resources.find(r => r.id === resource?.id)?.path
  const revision = snapshot ? undefined : (project && prior?.sourceProjectId === project.id ? prior.revision : null) ?? (task.startDetached ? undefined : task.startFrom?.tree)
  async function submit(form: HTMLFormElement) {
    if (busy || disabled) return
    setBusy(true)
    fail('')
    const origin = location.hash
    try {
      if (release) {
        const fields = new FormData(form)
        const issue = fields.get('issue')
        const tag = fields.get('tag')
        request.current ||= crypto.randomUUID()
        const { releaseId } = await api(`/tasks/${task.id}/${rollback ? 'rollback' : 'release'}`, {
          runId: release.id, revision: release.revision, requestId: request.current, repairTransferId,
          expectedId: release.runningService?.releaseId ?? null, rollbackId: rollback?.id,
          candidate: candidate && preview ? { id:candidate.id, head:preview.head, target:preview.target } : undefined,
          ...(issue && { issue: Number(issue) }), ...(tag && { tag }),
        })
        released(release.id, { releaseId, previous: target?.release?.id, rollback: !!rollback })
        if (more) ask('')
        void refresh()
      } else if (accept) {
        await api(`/tasks/${task.id}/accept`, { runId: run!.id, revision: run!.revision, latestRunId,
          versions: openedVersions })
        intent.accepted?.()
        await refresh()
      } else {
        request.current ||= crypto.randomUUID()
        const source = more
          ? { question, sourceRunId: run!.id }
          : run?.sourceRunId
            ? { question: run.question, sourceRunId: run.sourceRunId }
            : {}
        const { id } = await api(`/tasks/${task.id}/runs`, {
          ...assignment, ...source, projectId, resource: attach ? undefined : resource, inspectAcceptedRunId: inspection?.id,
          transferId: advance ? intent.transferId : undefined, requestId: request.current,
          method: selectedMethod && { name: selectedMethod.name, revision: selectedMethod.revision },
        })
        if (more) ask('')
        await refresh()
        if (origin === location.hash) location.hash = taskLink(task, advance ? undefined : id)
      }
      close()
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      if (selectedMethod && (message.startsWith(`方法 ${selectedMethod.name} 修订已变化`) || message === `当前没有方法 ${selectedMethod.name}`)) {
        rejectRevision(selectedMethod.revision)
      }
      fail(message)
      if (previewPath) {
        setPreview(undefined)
        try { setPreview(await api(previewPath)) } catch (error) { fail(String(error)) }
      }
      if (release) void refresh()
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title={rollback ? '回退服务' : release ? '上线此版本' : accept ? '验收任务' : more ? '要求补充' : advance ? '由负责人推进' : '安排工作'} close={busy ? () => {} : close}>
      <form
        className="action"
        onChange={() => {
          request.current = ''
        }}
        onSubmit={(e) => {
          e.preventDefault()
          void submit(e.currentTarget)
        }}
      >
        <h3>{task.goal}</h3>
        {run && intent.action !== 'release' && (
          <div className="notice">
            {attempt(task, run.id)}
            {more || accept ? '成果' : '执行'} · {run.executor} · {time(run.startedAt)}
            {run.revision && <p>代码版本 <code>{run.revision}</code></p>}
          </div>
        )}
        {accept ? (
          <>
            <div className="brief-materials">
              <h3>验收要求</h3><p>{task.criteria || '未填写'}</p>
              {task.context && <details><summary>工作背景</summary><p>{task.context}</p></details>}
            </div>
            <DeliveryFacts task={task} desk={desk} reading={run?.id} summary />
            {run && <RunChecks task={task} run={task.runs.find(r => r.id === run.id) ?? run} />}
            {run?.overall && <DeliveryBasis task={task} desk={desk} basis={run.overall} />}
            <p>验收所读的整份交付，不改变采用记录，也不会合并或上线。验收只针对这份交付，后续仍可讨论或继续推进。</p>
          </>
        ) : (
          <>
            {more ? (
              <label>
                补充要求
                <textarea
                  required
                  data-initial-focus
                  rows={3}
                  disabled={busy}
                  value={question}
                  onChange={(e) => { ask(e.target.value); fail('') }}
                  placeholder="结合这次成果，还要查什么？"
                />
              </label>
            ) : (
              !release && run?.question && <p>继续补充：{run.question}</p>
            )}
            {release ? <>
              <ReleaseNotice taskId={task.id} run={target ?? release} blocked={blocked} rollback={rollback} candidate={candidate} preview={preview} />
              {!blocked && !rollback && target?.gitTarget && <GitOptions target={target.gitTarget} busy={busy} />}
              {!blocked && !rollback && repairOwner && <label className="repair-choice">
                <input type="checkbox" checked={!!repairTransferId} disabled={busy}
                  onChange={e => setRepair(e.target.checked ? transfer!.id : undefined)} />
                <span>遇到文本冲突，交给{repairOwner.name}处理
                  <small>仅冲突时调用负责人的模型，可能产生费用。隔离验证后交回新版本，由你另行确认上线。</small>
                </span>
              </label>}
            </> : <>
              {snapshot ? <label>本次执行资源<select value={resourceKey} onChange={e => {
                selectResource(e.target.value)
                selectMethod({ revision: '' })
                fail('')
              }}>
                <option value="">只讨论，不使用目录</option>
                <option value="inspect">只读核对旧验收版本 {snapshot.revision?.slice(0, 12)}</option>
              </select></label> : project && !pinned && <ResourcePicker project={project} value={resourceKey} change={selectResource} />}
              <small>{attach ? `启动时关联工作台项目：${attach.name} #${attach.id}` : path ? '项目目录：' + path : project ? `${project.name} · 不访问项目目录` : '独立工作 · 不访问项目目录'}
                {!advance && ` · 本次委派后仍由${task.owner}负责`}</small>
              {advance && prior && isStage(prior) && <strong>接续{attempt(task, prior.id)}阶段稿，仍有缺口。</strong>}
              {canChooseMethod && <MethodPicker methods={methods} selected={selectedMethod} busy={busy}
                cleared={'cleared' in method ? method.cleared : undefined}
                change={revision => { selectMethod({ revision }); fail('') }}/>}
              <Assignment crew={task.crew} revision={revision} inspection={!!inspection}
                agents={desk.agents} lab={desk.lab} value={assignment} onChange={set}
                project={!!path || !!revision} advancing={advance ? task.participantIds : undefined} />
            </>}
          </>
        )}
        {error && <div role="alert" className="line">{error}
          {selectedMethod && <button type="button" className={selectedMethod.stale ? 'primary' : undefined} disabled={busy} onClick={() => {
            request.current = ''
            selectMethod({ cleared: selectedMethod.name })
            fail('')
            reload()
          }}>刷新方法列表</button>}
        </div>}
        <footer className="line">
          <button type="button" disabled={busy} onClick={close}>
            取消
          </button>
          {unavailable && <small>{accept && openedVersions !== versions ? '现行要求已变化，请返回重新核对。' : '工作状态已变化，请返回核对。'}</small>}
          <button className={selectedMethod?.stale ? undefined : 'primary'} disabled={busy || disabled}>
            {release ? busy ? '正在提交…' : rollback ? '确认回退服务' : '确认上线' : accept ? '确认验收' : more ? '提交补充' : advance ? '开始推进' : '委派工作'}
          </button>
        </footer>
      </form>
    </Modal>
  )
}

function Compose({ task, refresh }: Work) {
  const [text, write] = useDraft('note:' + task.id)
  const [kind, choose] = useDraft('kind:' + task.id)
  const [busy, setBusy] = useState(false)
  const request = useRef('')
  const [error, fail] = useState('')
  async function post() {
    setBusy(true)
    fail('')
    request.current ||= crypto.randomUUID()
    try {
      await api(`/tasks/${task.id}/board`, { kind: kind || 'note', text, requestId: request.current })
      write('')
      choose('')
      request.current = ''
      await refresh()
    } catch (e) {
      fail(String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault()
        void post()
      }}
      onChange={() => {
        request.current = ''
      }}
    >
      <textarea
        rows={3}
        value={text}
        aria-label="黑板内容"
        placeholder="留下发现、分歧或需要接手的人知道的事…"
        disabled={busy}
        onChange={(e) => write(e.target.value)}
      />
      <div className="line">
        <select aria-label="发言类型" value={kind || 'note'} onChange={(e) => choose(e.target.value)} disabled={busy}>
          <option value="note">留言</option>
          <option value="decision">决定</option>
        </select>
        <small>共享，不唤醒成员</small>
        <button className="end" disabled={busy || !text.trim()}>
          {kind === 'decision' ? '记录决定' : '发布留言'}
        </button>
      </div>
      {error && <div role="alert">{error}</div>}
    </form>
  )
}

const icons = { 讨论: MessageSquare, 决定: CheckCheck, 咨询: Mail, 交付: FileText, 进展: CornerDownRight }
export function Stream({
  entries,
  openChat,
  global = false,
  postTarget,
}: {
  postTarget?: PostTarget
  openChat: (chat: Chat) => void
  entries: { task: Task; change: Change }[]
  global?: boolean
}) {
  const [category, filter] = useState('')
  const [expanded, setExpanded] = useState(false)
  // 每次点击回执（包括同一帖）才重置筛选，轮询和之后的手动筛选不受影响。
  useLayoutEffect(() => {
    if (!postTarget?.postId) return
    filter('')
    setExpanded(!entries.slice(0, historyPreviewSize).some(({ change }) => change.key === 'post' + postTarget.postId))
  }, [postTarget])
  const items = category ? entries.filter(({ change }) => category === change.kind) : entries

  function renderPost({ task, change: c }: (typeof entries)[number]) {
    const Icon = icons[c.kind]
    const target = global
      ? '#events/' + (task.projectId ?? 'none') + '/' + task.id + (c.runId ? '/' + c.runId : '')
      : taskLink(task, c.runId)
    const label = (
      <>
        <b>{c.who}</b> {c.action}
      </>
    )
    return (
      <section key={task.id + c.key} className="post" data-kind={c.kind}
        data-post-id={c.key.startsWith('post') ? c.key.slice(4) : c.key}
        data-context-section="blackboard" data-context-label={c.key.startsWith('post')
          ? postLabel(c.key.slice(4), c.who) : `共享黑板 · ${c.who} · ${c.action}`}>
        <i>
          <Icon />
        </i>
        <div>
          {global && (
            <a className="origin" href={target}>
              {task.goal}
            </a>
          )}
          {c.mailId ? (
            <button className="quiet" onClick={() => openChat({ kind: 'thread', id: c.mailId! })}>
              {label}
              <ArrowUpRight />
            </button>
          ) : c.runId ? (
            <a href={target}>
              {label}
              <ArrowUpRight />
            </a>
          ) : (
            <span>{label}</span>
          )}
          {c.text && <p>{c.text}</p>}
          <time>{time(c.at)}</time>
        </div>
      </section>
    )
  }

  return (
    <>
      <div className="categories" aria-label="按动态筛选">
        {['', ...Object.keys(icons)].map((k) => (
          <button className="quiet" aria-pressed={category === k} key={k} onClick={() => {
            filter(k)
            setExpanded(false)
          }}>
            {k || '全部'}
          </button>
        ))}
      </div>
      <div className="posts">
        {!items.length && <p>还没有{category || '协作动态'}记录</p>}
        {items.slice(0, historyPreviewSize).map(renderPost)}
        {items.length > historyPreviewSize && (
          <button className="quiet stream-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? '收起' : `展开全部 ${items.length} 条`}
            <ChevronDown />
          </button>
        )}
        {expanded && items.slice(historyPreviewSize).map(renderPost)}
      </div>
    </>
  )
}
